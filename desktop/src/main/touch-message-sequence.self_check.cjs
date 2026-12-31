const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createTouchWorkflow } = require("./touch-workflow.cjs");
const { canContinueTouchResult, executeMessageSequence, messageParts } = require("./touch-message-sequence.cjs");
const { normalizeTouchLink } = require("./touch-media.cjs");
const { IMAGE_SEND_SCRIPT, sendWechatImage } = require("../../rpa/active_touch/wechat_image_send.dev.cjs");
const { main: runCli } = require("../../rpa/active_touch/active_touch_cli.cjs");
const { retrySkippedResults, skippedTaskSummary, textAttemptKey } = require("../../rpa/active_touch/touch_task_state.cjs");
const { classifyWechatFailureReason } = require("../shared/wechat-failure-policy.cjs");
const { createTaskPassportStore } = require("./task-passport.cjs");

// Each part of a multipart message is sent at most once: a part that may have
// been clicked stays unknown, and a later run never sends it (or any verified
// part) again.
async function checkSequenceExactlyOnce() {
  const parts = messageParts("文字", ["image-one"]);
  const row = {};
  let calls = [];
  const sequence = (execute) => executeMessageSequence({ row, parts, execute, persist: () => {}, isEnabled: () => true });
  const late = await sequence(async (_part, index, transition) => {
    calls.push(index);
    if (index === 0) return { ok: true, state: { real_send_status: "sent_verified" } };
    transition("clicked");
    return { ok: false, send_attempted: false, blocked_reason: "late_not_attempted" };
  });
  assert.deepEqual(row.message_parts.map((part) => part.status), ["sent_verified", "outcome_unknown"],
    "a late not_attempted must not downgrade a part that reached the click");
  assert.equal(late.send_attempted, null);
  for (const status of ["outcome_unknown", "sending", "prepared", "clicked"]) {
    row.message_parts[1].status = status;
    calls = [];
    const again = await sequence(async (_part, index) => { calls.push(index); return { ok: true, state: { real_send_status: "sent_verified" } }; });
    assert.deepEqual(calls, [], `a ${status} part and the verified text must never be sent again`);
    assert.equal(again.blocked_reason, "touch_part_outcome_unknown");
    assert.equal(again.send_attempted, null);
  }
}

async function checkTouchMessageSequence() {
  await checkSequenceExactlyOnce();
  assert.deepEqual(require("../shared/failure-diagnostics.cjs").sanitizeFailureDiagnostics(null), {}, "empty legacy diagnostic details remain valid");
  assert.match(IMAGE_SEND_SCRIPT, /public static bool SendControlChord\(ushort key\)[\s\S]*SendInput\(/u,
    "image send driver must define Win32 SendInput SendControlChord");
  assert.match(IMAGE_SEND_SCRIPT, /public static bool SendVirtualKey\(ushort key\)[\s\S]*SendInput\(/u,
    "image send driver must define Win32 SendInput SendVirtualKey");
  assert.match(IMAGE_SEND_SCRIPT, /function Image-Keys[\s\S]*SendControlChord\(0x56\)[\s\S]*SendControlChord\(0x41\)[\s\S]*SendVirtualKey\(0x08\)[\s\S]*SendKeys\]::SendWait/u,
    "Image-Keys must prefer Win32 SendInput for Ctrl+V / Ctrl+A / Backspace with SendKeys fallback");
  const { describeInterferingProcess } = require("./touch-workflow-evidence.cjs");
  assert.equal(describeInterferingProcess("seappservice"), "360浏览器/桌面助手");
  assert.equal(describeInterferingProcess("360tray"), "360安全卫士/杀毒");
  assert.equal(describeInterferingProcess("sogoucloud"), "搜狗输入法");
  assert.equal(describeInterferingProcess("unknownoverlay"), "外部程序（unknownoverlay）");
  assert.equal(describeInterferingProcess("none"), "");
  assert.equal(describeInterferingProcess(""), "");
  assert.match(IMAGE_SEND_SCRIPT, /function Clear-ImageComposer[\s\S]*Image-Keys "\^a" \$mainWindow[\s\S]*Image-Keys "\{BACKSPACE\}" \$mainWindow[\s\S]*Wait-SendButton \$false[\s\S]*image_existing_draft_clear_failed/u,
    "a verified image composer must replace and then prove removal of any stale draft");
  assert.match(IMAGE_SEND_SCRIPT, /function Invoke-ImageClipboardWrite[\s\S]*hresult_800401D0[\s\S]*InnerException[\s\S]*attempt -eq 5[\s\S]*80 \* \$attempt/u,
    "transient clipboard contention must inspect wrapped exceptions and retry with bounded backoff");
  assert.match(IMAGE_SEND_SCRIPT, /Invoke-ImageClipboardWrite "image_write"[\s\S]*Invoke-ImageClipboardWrite "image_file_write"/u,
    "both the bitmap and the file-list paste must use the bounded clipboard retry");
  assert.match(IMAGE_SEND_SCRIPT, /Wait-PasteAccepted \$imagePasteWaitMs[\s\S]*Clear-ImageComposer -Force[\s\S]*SetFileDropList[\s\S]*Wait-PasteAccepted \$imagePasteWaitMs[\s\S]*if \(-not \$accepted\) \{ throw "image_paste_not_accepted" \}/u,
    "an ignored bitmap paste must fall back once to the file itself, then stop before any click");
  // 1.3.4 field (Win10 19042): a picture that took over 3 s to appear was judged ignored, the colour-based
  // clear skipped, and two copies stayed in the box. Wait longer, clear without trusting the colour, never
  // let a late first picture join the second paste, and leave nothing behind when the paste is given up.
  assert.match(IMAGE_SEND_SCRIPT, /\$imagePasteWaitMs = 8000/u);
  assert.match(IMAGE_SEND_SCRIPT, /function Clear-ImageComposer\(\[switch\]\$Force\) \{\s*Click-ImagePoint \$inputX \$inputY \$mainWindow\s*if \(-not \$Force -and -not \(Test-SendButtonActive\)\) \{ return \}\s*Image-Keys "\^a" \$mainWindow\s*Image-Keys "\{BACKSPACE\}" \$mainWindow\s*if \(-not \(Wait-SendButton \$false 1500\)\) \{ throw "image_existing_draft_clear_failed" \}/u,
    "the forced clear deletes whatever the send button shows, and a box that will not empty stops the paste");
  assert.match(IMAGE_SEND_SCRIPT, /if \(\$Force -and \(Wait-SendButton \$true \$imageClearSettleMs\)\) \{[\s\S]*?throw "image_paste_not_accepted"\s*\}/u,
    "a picture landing after the clear is deleted and the paste given up, so no second paste joins it");
  assert.match(IMAGE_SEND_SCRIPT, /function Wait-PasteAccepted[\s\S]*GetForegroundWindow\(\) -ne \$mainWindow\) \{ return "dialog" \}[\s\S]*Test-SendButtonActive\) \{ return "composer" \}/u,
    "a preview window opening late ends the wait like a green send button");
  assert.match(IMAGE_SEND_SCRIPT, /\} catch \{\s*\$imageError = \$_\s*if \(-not \$sendAttempted -and -not \$dialog -and \[string\]\$imageError\.Exception\.Message -ceq "image_paste_not_accepted"\) \{\s*try \{ \[void\]\(Observe-ImageConversation\); Clear-ImageComposer -Force \} catch \{\s*if \(\$_\.Exception\.Message -ceq "wechat_window_unresponsive"\)/u,
    "only our own give-up is cleaned, and only while the same conversation is still open");
  {
    const number = (pattern) => Number((IMAGE_SEND_SCRIPT.match(pattern) || [])[1]);
    const wait = number(/\$imagePasteWaitMs = (\d+)/u), settle = number(/\$imageClearSettleMs = (\d+)/u);
    const budget = number(/paste = (\d+);/u), clipboardJoin = number(/imageClipboardWriteJoinTimeoutMs = (\d+)/u);
    // Two waits, the forced clear (1.5 s + settle, twice in the worst case), two 350 ms pauses, five slow clipboard writes.
    const worst = 2 * wait + 2 * (1500 + settle) + 2 * 350 + 5 * clipboardJoin;
    assert.ok(Number.isFinite(worst) && worst < budget, `paste stage worst case ${worst} ms must stay inside its ${budget} ms budget`);
  }
  {
    // Run the real wait and clear functions with a scripted send button (no WeChat, no keys sent).
    const { runPowerShell } = require("../../rpa/active_touch/wechat_window_driver.cjs");
    const slice = (start, end) => IMAGE_SEND_SCRIPT.slice(IMAGE_SEND_SCRIPT.indexOf(start), IMAGE_SEND_SCRIPT.indexOf(end, IMAGE_SEND_SCRIPT.indexOf(start)));
    const functions = slice("function Wait-SendButton", "function Observe-ImageConversation");
    const fixture = runPowerShell(`
$ErrorActionPreference = "Stop"
$script:clock = 0
function Get-UptimeMs { return $script:clock }
function Start-Sleep { param([int]$Milliseconds) $script:clock += $Milliseconds }
function Assert-ImageWindowIdentity([IntPtr]$window) {}
function Assert-ImageLease {}
${slice("function Assert-ImageWindow(", "function Settle-ImageInputLease")}
function Click-ImagePoint([int]$x, [int]$y, [IntPtr]$window) { Assert-ImageWindow $window }
function Image-Keys([string]$keys, [IntPtr]$window) { if ($keys -eq "{BACKSPACE}") { $script:deletes++ ; $script:green = $false } }
# The send button turns green on its own at $script:lateAt (a picture landing late), unless deleted after.
function Test-SendButtonActive { if ($script:lateAt -ge 0 -and $script:clock -ge $script:lateAt -and -not $script:lateDone) { $script:lateDone = $true; $script:green = $true }; return $script:green }
Add-Type 'public static class Win32WechatSendMessage { public static bool Hung; public static bool Responds(System.IntPtr win) { return !Hung; } public static System.IntPtr Front = new System.IntPtr(7); public static System.IntPtr GetForegroundWindow() { return Front; } }'
$mainWindow = [IntPtr]7; $inputX = 1; $inputY = 1
${functions}
function Run-Clear([int]$lateAt) {
  $script:clock = 0; $script:deletes = 0; $script:green = $false; $script:lateAt = $lateAt; $script:lateDone = $false
  try { Clear-ImageComposer -Force; return @{ outcome = "clean"; deletes = $script:deletes } }
  catch { return @{ outcome = [string]$_.Exception.Message; deletes = $script:deletes } }
}
$quiet = Run-Clear -1
$late = Run-Clear 1700
[Win32WechatSendMessage]::Hung = $true
$blocked = Run-Clear -1
[Win32WechatSendMessage]::Hung = $false
$script:clock = 0; $script:green = $false; $script:lateAt = -1
[Win32WechatSendMessage]::Front = [IntPtr]7
$noneAccepted = Wait-PasteAccepted 1000
[Win32WechatSendMessage]::Front = [IntPtr]9
$dialogAccepted = Wait-PasteAccepted 1000
@{ ok = $true; quiet = $quiet; late = $late; blocked = $blocked; none = $noneAccepted; dialog = $dialogAccepted } | ConvertTo-Json -Compress -Depth 4
`, {}, { ensure: false, timeout: 60_000 });
    assert.equal(fixture.ok, true, JSON.stringify(fixture));
    assert.deepEqual(fixture.quiet, { outcome: "clean", deletes: 1 }, "an empty box after the delete lets the file paste go ahead");
    assert.deepEqual(fixture.blocked, { outcome: "wechat_window_unresponsive", deletes: 0 }, "do not clear a draft in a hung window");
    assert.deepEqual(fixture.late, { outcome: "image_paste_not_accepted", deletes: 2 }, "a picture landing after the delete is deleted and the paste given up");
    assert.equal(fixture.none, "", "no green button and no preview: not accepted");
    assert.equal(fixture.dialog, "dialog", "a preview window ends the wait");
  }
  assert.doesNotMatch(IMAGE_SEND_SCRIPT, /Read-ImageDraft|Image-Fingerprint|Invoke-ImageClipboardRead/u,
    "image sending must never depend on copying the WeChat draft back out");
  assert.match(IMAGE_SEND_SCRIPT, /imageStageBudgets[\s\S]*existing_draft_clear = 15000[\s\S]*image_load = 60000[\s\S]*clipboard_bitmap = 45000[\s\S]*paste = 60000[\s\S]*click_send = 30000[\s\S]*post_confirm = 30000/u,
    "image sending must expose bounded per-stage budgets");
  assert.match(IMAGE_SEND_SCRIPT, /WriteLine\("image_progress:" \+ \$payload\)/u,
    "image sending must persist fixed-token stage progress diagnostics");
  assert.match(IMAGE_SEND_SCRIPT, /imageLeaseSettleIntervalMs = 30[\s\S]*imageLeaseSettleSamples = 2[\s\S]*imageLeaseSettleTimeoutMs = 250/u,
    "image lease settling must use fixed documented bounds");
  assert.match(IMAGE_SEND_SCRIPT, /image_send_stage:script_started[\s\S]*image_preload:observation_start[\s\S]*image_preload:image_add_type_start/u,
    "image script must emit startup and preload markers");
  assert.match(IMAGE_SEND_SCRIPT, /imageClipboardWriteJoinTimeoutMs = 5000[\s\S]*image_clipboard_write_timeout/u,
    "clipboard writes must have fixed timeout budget");
  assert.match(IMAGE_SEND_SCRIPT, /function Wait-SendButton[\s\S]*Assert-ImageWindowIdentity \$mainWindow[\s\S]*Test-SendButtonActive/u,
    "send-button polling must avoid lease assertions");
  assert.match(IMAGE_SEND_SCRIPT, /script_line = \$scriptLine[\s\S]*source_file[\s\S]*source_line = \$sourceLine/u,
    "image failures must include script/source line mapping");
  assert.doesNotMatch(IMAGE_SEND_SCRIPT, /TickCount64/u,
    "PowerShell image scripts must not use .NET Core-only TickCount64");
  assert.match(fs.readFileSync(path.join(__dirname, "../renderer/WechatWorkflow.tsx"), "utf8"),
    /touch_pre_send_failure_streak:\s*"这几位联系人发送前没有准备好，已跳过，没有发送。"/u,
    "a same-cause streak reads as skipped contacts, never as a request to verify");
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "../shared/wechat-rule-catalog.json"), "utf8"));
  const literalReasons = [...IMAGE_SEND_SCRIPT.matchAll(/throw "(image_[a-z0-9_]+)"/g)].map((match) => match[1]);
  const classifiedReasons = new Set(catalog.filter((entry) => entry?.file === "desktop/rpa/active_touch/wechat_image_send.dev.cjs" && typeof entry.reason === "string").map((entry) => entry.reason));
  for (const reason of literalReasons) assert.equal(classifiedReasons.has(reason), true, `${reason} must be classified in wechat-rule-catalog`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-touch-sequence-"));
  require("./diagnostics.cjs").configureDiagnostics({ rootDir: root });
  const contact = { id: "selected", name: "测试客户", remark: "陈东海", nickname: "测试客户", wechatId: "test_customer", wechatAccountId: "test_account", allowed: true };
  const secondContact = { id: "selected-two", name: "第二位测试客户", nickname: "第二位测试客户", wechatId: "test_customer_two", wechatAccountId: "test_account", allowed: true };
  const thirdContact = { id: "selected-three", name: "第三位测试客户", nickname: "第三位测试客户", wechatId: "test_customer_three", wechatAccountId: "test_account", allowed: true };
  const fourthContact = { id: "selected-four", name: "第四位测试客户", nickname: "第四位测试客户", wechatId: "test_customer_four", wechatAccountId: "test_account", allowed: true };
  const imageId = "a".repeat(64);
  const calls = [];
  let failImage = true, unknown = false, loginRequired = false, searchUnavailable = false, searchIdentityUnverified = false, networkLookupMisclick = false, externalInputBlocks = 0, recoverableFailures = 0, atomicMismatch = false, enabled = true, pauseAfterText = false;
  const clock = new Date(2026, 8, 3, 12, 0, 0);
  const config = {
    dataDir: root, now: () => clock, random: () => 0, readContacts: () => [contact, secondContact],
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} }, drivers: {},
    mediaStore: { validateIds: ids => ids, resolve: id => ({ sha256: id, path: "isolated-image.png" }) },
    runStep: (args, options) => runCli(["node", "active_touch_cli.cjs", ...args, "--data-dir", options.dataDir]),
    execute: async (options) => {
      const selected = await options.runStep("select-customer", ["--id", options.contactId]);
      assert.equal(selected.ok, true, JSON.stringify(selected));
      assert.equal(selected.state.selected_customer.id, options.contactId);
      const kind = options.image ? "image" : options.message === "https://example.com/product" ? "link" : "text";
      calls.push({ kind, baseDir: options.baseDir, attemptId: options.attemptId, imageId: options.image?.sha256, message: options.message });
      if (kind === "text" && loginRequired) {
        return { ok: false, send_attempted: false, blocked_reason: "wechat_login_required", error: "微信需要重新登录" };
      }
      if (kind === "text" && options.contactId === contact.id && searchUnavailable) {
        return { ok: false, send_attempted: false, blocked_reason: "exact_search_result_not_found", error: "未找到该联系人的精确公开微信号搜索结果" };
      }
      if (kind === "text" && options.contactId === contact.id && searchIdentityUnverified) {
        return { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified", error: "搜索结果身份无法唯一确认" };
      }
      if (kind === "text" && options.contactId === contact.id && networkLookupMisclick) {
        return {
          ok: false,
          send_attempted: false,
          blocked_reason: "wechat_search_network_lookup_misclick",
          error: "误点网络查找入口，已关闭资料弹窗",
          landing_recovered: true,
          poisoned_candidate: { fingerprint: "huatengcangku-fixture", mode: "exact_wechat_id_local_visual" }
        };
      }
      if (kind === "text" && externalInputBlocks > 0) {
        externalInputBlocks -= 1;
        return { ok: false, send_attempted: false, blocked_reason: "wechat_external_input_detected", action: "click-search-result-dry-run", error: "检测到人工输入" };
      }
      if (kind === "text" && recoverableFailures > 0) {
        recoverableFailures -= 1;
        return { ok: false, send_attempted: false, blocked_reason: "input_draft_read_failed", error: "草稿读取失败" };
      }
      if (kind === "text" && options.contactId === contact.id && atomicMismatch) {
        return { ok: false, send_attempted: false, blocked_reason: "atomic_conversation_changed", error: "当前会话身份发生变化" };
      }
      if (kind === "image" && failImage) {
        if (unknown) options.onTransition("prepared");
        return { ok: false, send_attempted: unknown ? true : false, blocked_reason: "simulated_image_failure" };
      }
      options.onTransition("sent_verified");
      if (kind === "text" && pauseAfterText) enabled = false;
      return { ok: true, state: { real_send_status: "sent_verified" } };
    }
  };
  let workflow = createTouchWorkflow(config);
  const payload = workflow.prepareWorkflowTask({ script: "{称呼}，这是产品介绍。", contactIds: [contact.id], imageIds: [imageId], link: "https://example.com/product" });
  const record = { id: crypto.randomUUID(), payload, progress: { done: 0 }, status: "running" };
  const context = { isEnabled: () => enabled };
  let result = await workflow.runWorkflowStep(record, context);
  assert.equal(result.status, "pending");
  assert.equal(result.waitingReason, "wechat_pre_send_recovery");
  assert.equal(result.progress.done, 0, "A sent text must not complete a contact with an unsent image");
  assert.equal(workflow.canRetryWorkflowTask(record, payload), false, "automatic recovery is already scheduled");
  assert.deepEqual(calls.map(call => call.kind), ["text", "image"]);
  assert.match(calls[0].message, /^陈总，/, "the frozen remark must reach the actual text-send boundary");
  failImage = false;
  workflow = createTouchWorkflow(config);
  result = await workflow.runWorkflowStep(record, context);
  assert.equal(result.status, "completed");
  assert.deepEqual(calls.map(call => call.kind), ["text", "image", "image", "link"], "Restart resumes at the unsent image without repeating text");
  assert.equal(calls[1].baseDir, calls[2].baseDir, "Retries retain the same part transaction");
  assert.equal(calls[1].attemptId, calls[2].attemptId);
  assert.notEqual(calls[0].baseDir, calls[3].baseDir, "Text and link receipts must be isolated");
  await workflow.runWorkflowStep(record, context);
  assert.equal(calls.length, 4, "Completed contacts are not sent again");
  assert.equal((await workflow.runWorkflowStep({ ...record, payload: { ...payload, link: "https://example.com/changed" } }, context)).status, "needs_attention");

  failImage = true; unknown = true;
  const uncertain = { ...record, id: crypto.randomUUID() };
  result = await workflow.runWorkflowStep(uncertain, context);
  // Unattended: the unconfirmable image counts as sent; nobody is asked, and the run goes on.
  assert.equal(result.status, "pending", "an unknown image never stops the task");
  assert.equal(result.result.assumedSent, true);
  assert.equal(workflow.describeUnknownWorkflowTask(uncertain), null, "nothing is left for the customer to confirm");
  const count = calls.length;
  failImage = false; unknown = false;
  result = await createTouchWorkflow(config).runWorkflowStep(uncertain, context);
  assert.equal(result.status, "completed");
  assert.deepEqual(calls.slice(count).map(call => call.kind), ["link"], "only the segment after the unconfirmed image runs; the image is never resent");

  // Two contacts: the first contact has an unconfirmable image; the run finishes that contact
  // and moves on to the second without anyone confirming anything.
  failImage = true; unknown = true;
  const twoPayload = workflow.prepareWorkflowTask({ script: "未知结果继续下一位", contactIds: [contact.id, secondContact.id], imageIds: [imageId] });
  const twoContacts = { ...record, id: crypto.randomUUID(), payload: twoPayload };
  const beforeTwo = calls.length;
  result = await createTouchWorkflow(config).runWorkflowStep(twoContacts, context);
  assert.equal(result.status, "pending");
  failImage = false; unknown = false;
  for (let step = 0; result.status !== "completed" && step < 6; step += 1) { clock.setTime(clock.getTime() + 60 * 60 * 1000); result = await createTouchWorkflow(config).runWorkflowStep(twoContacts, context); }
  assert.equal(result.status, "completed");
  assert.deepEqual(calls.slice(beforeTwo).map(call => call.kind), ["text", "image", "text", "image"], "the unconfirmed image is not resent and the second contact still runs");

  const taskFile = (id) => path.join(root, "workflow-tasks", crypto.createHash("sha256").update(id).digest("hex"), "touch_task.json");
  {
    const item = { ...record, id: crypto.randomUUID(), payload: workflow.prepareWorkflowTask({
      script: "断点回放", contactIds: [contact.id, secondContact.id] }) };
    const file = taskFile(item.id);
    let tick = clock.getTime(), firstSearch = true, pause = new AbortController();
    const sent = [];
    const step = async () => {
      tick += 120_000;
      const outcome = await createTouchWorkflow({ ...config, now: () => new Date(tick), execute: async input => {
        if (firstSearch) {
          firstSearch = false;
          pause.abort();
          return { ok: false, send_attempted: false, blocked_reason: "exact_search_result_not_found" };
        }
        sent.push(input.contactId);
        input.onTransition("sent_verified");
        throw new Error("late error after verified receipt");
      } }).runWorkflowStep(item, { ...context, signal: pause.signal });
      item.progress = outcome.progress;
      return outcome;
    };
    setImmediate(() => pause.abort());
    assert.equal((await step()).progress.done, 0);
    assert.equal(firstSearch, true, "a queued pause must run before the next contact search");
    pause = new AbortController();
    assert.equal((await step()).progress.done, 0, "a late search failure cannot turn Pause into a skip");
    pause = new AbortController();
    assert.equal((await step()).progress.verifiedSent, 1);
    assert.equal((await step()).progress.verifiedSent, 2);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    Object.assign(saved, { status: "running", current_index: 0, auto_retry_round_done: true });
    Object.assign(saved.results[0], { status: "outcome_unknown", send_attempted: null, retry_blocked: true });
    delete saved.results[0].verified_at;
    fs.writeFileSync(file, JSON.stringify(saved));
    item.progress = { done: 1, total: 2, verifiedSent: 1 };
    await step();
    assert.equal((await step()).status, "completed");
    assert.equal(item.progress.verifiedSent, 1, "the unknown row stays outside verified totals");
    assert.equal(item.progress.protectedParts, 2, "the unknown click still counts for backup safety");
    Object.assign(saved.results[0], { status: "generated", send_attempted: false, retry_blocked: false });
    fs.writeFileSync(file + ".bak", JSON.stringify(saved));
    fs.writeFileSync(file, "{truncated");
    assert.equal((await step()).status, "needs_attention", "a backup predating the unknown click cannot replay it");
    saved.current_index = saved.total;
    saved.results[0].status = "pending";
    fs.writeFileSync(file, JSON.stringify(saved));
    item.progress = { done: 1, total: 2, verifiedSent: 1 };
    assert.equal((await step()).status, "needs_attention", "the cursor cannot silently discard an unsent row");
    assert.deepEqual(sent, [contact.id, secondContact.id], "a rewound unknown cannot fall through and resend its verified neighbour");
    saved.status = "completed";
    saved.results = saved.results.map(({ id }) => ({ id, status: "pre_send_skipped", send_attempted: false }));
    const nextAt = saved.next_send_not_before = new Date(tick + 30_000).toISOString();
    for (const row of saved.results) assert.ok(retrySkippedResults(saved, [row.id]).ok);
    assert.equal(saved.current_index, 0, "two selections before continuing must keep the first one");
    assert.equal(saved.next_send_not_before, nextAt);
  }
  for (const receipt of ["not_attempted", "sent_verified", "mismatched"]) {
    const item = { ...record, id: crypto.randomUUID() };
    const file = taskFile(item.id);
    let checkpoint, worker;
    await createTouchWorkflow({ ...config, execute: async input => {
      if (!input.image) return config.execute(input);
      input.onTransition("prepared");
      checkpoint = fs.readFileSync(file);
      worker = input;
      return { ok: false, send_attempted: false, blocked_reason: "workflow_paused" };
    } }).runWorkflowStep(item, context);
    // The worker wrote the receipt, then the app stopped before its callback.
    const binding = crypto.createHash("sha256").update(JSON.stringify([receipt === "mismatched" ? "other" : worker.attemptId, imageId])).digest("hex");
    fs.writeFileSync(path.join(worker.baseDir, "image-send.json"), JSON.stringify({ binding, status: receipt === "sent_verified" ? receipt : "not_attempted" }));
    fs.writeFileSync(file, checkpoint);
    const before = calls.length;
    const resumed = await createTouchWorkflow(config).runWorkflowStep(item, context);
    assert.deepEqual(calls.slice(before).map(call => call.kind), receipt === "not_attempted" ? ["image", "link"] : ["link"]);
    assert.equal(resumed.progress.verifiedSent, receipt === "mismatched" ? 0 : 1);
    if (receipt === "mismatched") assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).results[0].status, "outcome_unknown_skipped");
  }
  // A legacy async backup can still say "generated" after the queue recorded a
  // verified send. Only a matching ledger can safely reconcile that difference.
  for (const match of ["other_contact", "other_message", "exact"]) {
    const item = { ...record, id: crypto.randomUUID(), payload: workflow.prepareWorkflowTask({ script: "备份恢复", contactIds: [contact.id] }) };
    const file = taskFile(item.id);
    let attempts = 0, backup;
    const mock = { ...config, execute: async () => {
      attempts++;
      const old = JSON.parse(fs.readFileSync(file, "utf8"));
      Object.assign(old.results[0], { status: "generated", retry_blocked: false, send_attempted: false });
      backup = JSON.stringify(old);
      return { ok: true, state: { real_send_status: "sent_verified" } };
    } };
    item.progress = (await createTouchWorkflow(mock).runWorkflowStep(item, context)).progress;
    assert.equal(item.progress.verifiedSent, 1);
    fs.writeFileSync(file + ".bak", backup);
    fs.writeFileSync(file, "{truncated");
    const row = JSON.parse(backup).results[0];
    if (match === "other_message") {
      fs.writeFileSync(file, backup);
      item.progress = { done: 0, total: 1 };
    }
    const key = textAttemptKey(row.request_id, row.id, match === "other_message" ? "旧文案" : row.message);
    fs.writeFileSync(path.join(path.dirname(file), "state.json"), JSON.stringify({ real_send_status: "sent_verified",
      real_send_attempt_key: key, real_send_attempts: { [key]: "sent_verified" },
      task_context: { task_id: item.id, contact_id: match === "other_contact" ? secondContact.id : contact.id, current_index: 0 } }));
    const restored = createTouchWorkflow(mock);
    const outcome = await restored.runWorkflowStep(item, context);
    assert.equal(outcome.status, match === "exact" ? "completed" : "needs_attention");
    if (match === "other_message") {
      assert.equal((await restored.runWorkflowStep(item, context)).status, "needs_attention", "a second continue cannot bypass a mismatched receipt");
    } else assert.equal(outcome.progress.verifiedSent, 1);
    if (match !== "exact") assert.equal(restored.canRetryWorkflowTask(item, item.payload), false);
    assert.equal(attempts, 1);
  }
  {
    // Restore the exact instant after the image result became uncertain, before
    // the row-level result was written. Only the untouched link may go out.
    const item = { ...record, id: crypto.randomUUID() };
    const file = taskFile(item.id);
    let checkpoint;
    await createTouchWorkflow({ ...config, execute: async (input) => {
      if (!input.image) return config.execute(input);
      input.onTransition("outcome_unknown");
      checkpoint = fs.readFileSync(file + ".bak");
      return { ok: false, send_attempted: true };
    } }).runWorkflowStep(item, context);
    fs.writeFileSync(file + ".bak", checkpoint);
    fs.writeFileSync(file, "{truncated");
    const before = calls.length;
    const resumed = await createTouchWorkflow(config).runWorkflowStep(item, context);
    assert.deepEqual(calls.slice(before).map((call) => call.kind), ["link"]);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.progress.verifiedSent, 0, "an unconfirmed image must not inflate verified delivery");
  }
  // WeChat's message database settles an unconfirmed segment: on record means verified (no
  // internal review); not on record is still never resent, only flagged for our review.
  for (const onRecord of [true, false]) {
    const asked = [];
    const dbConfig = { ...config, receipts: { confirmSent: async (username, sinceSeconds, part) => { asked.push({ username, kind: part.kind, since: Number.isFinite(sinceSeconds) }); return onRecord; } } };
    const dbRecord = { ...record, id: crypto.randomUUID() };
    failImage = true; unknown = true;
    result = await createTouchWorkflow(dbConfig).runWorkflowStep(dbRecord, context);
    assert.equal(result.status, "pending");
    assert.deepEqual(asked, [{ username: contact.id, kind: "image", since: true }], "the receipt is looked up for this contact and segment");
    failImage = false; unknown = false;
    const beforeDb = calls.length;
    result = await createTouchWorkflow(dbConfig).runWorkflowStep(dbRecord, context);
    assert.equal(result.status, "completed");
    assert.deepEqual(calls.slice(beforeDb).map(call => call.kind), ["link"], "the image is never resent either way");
    const row = JSON.parse(fs.readFileSync(taskFile(dbRecord.id), "utf8")).results[0];
    assert.equal(row.message_parts[1].db_confirmed === true, onRecord);
    assert.equal(row.message_parts[1].assumed_sent === true, !onRecord);
    assert.equal(row.needs_internal_review === true, !onRecord);
  }
  {
    // A Moments task may leave WeChat on the Moments page: each contact first returns to the chat
    // page, before its search. A failed return never blocks the send; the search step decides.
    const order = [];
    for (const restore of [async () => { order.push("restore"); return { ok: true, changed: true }; },
      async () => { order.push("restore"); throw new Error("window gone"); }]) {
      const chatConfig = { ...config, restoreChatSurface: restore,
        execute: async (options) => { order.push("send"); options.onTransition("sent_verified"); return { ok: true, state: { real_send_status: "sent_verified" } }; } };
      const chatWorkflow = createTouchWorkflow(chatConfig);
      const chatRecord = { ...record, id: crypto.randomUUID(), payload: chatWorkflow.prepareWorkflowTask({ script: "回到聊天页测试", contactIds: [contact.id] }) };
      assert.equal((await chatWorkflow.runWorkflowStep(chatRecord, context)).status, "completed");
    }
    assert.deepEqual(order, ["restore", "send", "restore", "send"]);
  }
  {
    // A plain text whose send crashed mid-way but which WeChat recorded is an ordinary verified send.
    const crashConfig = { ...config, receipts: { confirmSent: (username, sinceSeconds, part) => part.kind === "text" && /文字回执/u.test(part.text) },
      execute: async (options) => { options.onTransition("clicked"); throw new Error("driver crashed after click"); } };
    const crashWorkflow = createTouchWorkflow(crashConfig);
    const crashRecord = { ...record, id: crypto.randomUUID(), payload: crashWorkflow.prepareWorkflowTask({ script: "文字回执测试", contactIds: [contact.id] }) };
    result = await crashWorkflow.runWorkflowStep(crashRecord, context);
    assert.equal(result.status, "completed");
    assert.equal(result.result.deliveryStatus, "sent_verified");
    assert.equal(result.result.confirmedBy, "database");
    const row = JSON.parse(fs.readFileSync(taskFile(crashRecord.id), "utf8")).results[0];
    assert.equal(row.status, "sent_verified");
    assert.equal(row.needs_internal_review, undefined);
  }

  const legacyCalls = [];
  const legacyConfig = { ...config, execute: async (options) => {
    legacyCalls.push(options.attemptId);
    options.onTransition("clicked");
    return { ok: false, send_attempted: true, blocked_reason: "input_draft_read_failed" };
  } };
  // A 1.1.20 task left paused on an unknown text send (from before unattended mode) is decided
  // automatically on the next run: counted as sent, never resent, nothing left to confirm.
  {
    const legacyWorkflow = createTouchWorkflow(legacyConfig);
    const legacyPayload = legacyWorkflow.prepareWorkflowTask({ script: "1.1.20 单文字未知结果", contactIds: [contact.id] });
    const legacyRecord = { ...record, id: crypto.randomUUID(), payload: legacyPayload };
    await legacyWorkflow.runWorkflowStep(legacyRecord, context);
    const legacyDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(legacyRecord.id).digest("hex"));
    const legacyStateFile = path.join(legacyDir, "touch_task.json");
    const legacyState = JSON.parse(fs.readFileSync(legacyStateFile, "utf8"));
    legacyState.source_build_id = "20260912T0824Z";
    legacyState.status = "paused";
    legacyState.current_index = 0;
    delete legacyState.completed_at;
    legacyState.results[0].status = "outcome_unknown";
    legacyState.results[0].awaiting_resolution = true;
    delete legacyState.results[0].message_parts;
    delete legacyState.results[0].skip_record;
    fs.writeFileSync(legacyStateFile, JSON.stringify(legacyState, null, 2));
    const beforeLegacyRun = legacyCalls.length;
    const legacyResult = await createTouchWorkflow(legacyConfig).runWorkflowStep(legacyRecord, context);
    const resolvedLegacyState = JSON.parse(fs.readFileSync(legacyStateFile, "utf8"));
    assert.equal(legacyResult.status, "completed", "an old unknown result is no longer handed to the customer");
    assert.equal(legacyCalls.length, beforeLegacyRun, "an old unknown text is never sent again");
    assert.equal(resolvedLegacyState.results[0].status, "outcome_unknown_skipped");
    assert.equal(resolvedLegacyState.results[0].needs_internal_review, true);
    assert.equal(createTouchWorkflow(legacyConfig).describeUnknownWorkflowTask(legacyRecord), null);
  }

  failImage = false; unknown = false; pauseAfterText = true;
  const paused = { ...record, id: crypto.randomUUID(), payload: workflow.prepareWorkflowTask({ script: "旧介绍", contactIds: [contact.id, secondContact.id], imageIds: [imageId], link: "https://example.com/product" }) };
  result = await workflow.runWorkflowStep(paused, context);
  assert.equal(result.status, "pending");
  const pausedDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(paused.id).digest("hex"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(pausedDir, "touch_task.json"), "utf8")).results[0].environment_recovery_started_at,
    undefined, "workflow_paused must not start an environment failure clock");
  enabled = true; pauseAfterText = false;
  const pausedCount = calls.length;
  let previous = paused.payload;
  paused.payload = workflow.updateWorkflowTask(paused.id, { ...previous, script: "新介绍", imageIds: [], link: "" }, previous);
  const editedState = JSON.parse(fs.readFileSync(path.join(pausedDir, "touch_task.json"), "utf8"));
  assert.equal(editedState.results[0].status, "partial_sent_skipped", "editing a paused partial delivery passes its remaining parts instead of continuing old content");
  assert.equal(editedState.results[0].message_parts[0].status, "sent_verified", "the verified text receipt is retained");
  assert.equal(editedState.results[0].skip_record.reasonCode, "task_edited_after_partial_send");
  assert.equal(workflow.describeSkippedWorkflowTask(paused).skipped_records[0].retryable, false, "an edited partial delivery must never be resent by retry-skipped");
  assert.equal(workflow.describeSkippedWorkflowTask(paused).skipped_breakdown.partial_sent, 1);
  assert.equal(workflow.canRetryWorkflowTask(paused, paused.payload), true, "passing a partial sequence leaves the task resumable");
  previous = paused.payload;
  const replacementImage = "b".repeat(64);
  paused.payload = workflow.updateWorkflowTask(paused.id, { ...previous, imageIds: [replacementImage] }, previous);
  result = await createTouchWorkflow(config).runWorkflowStep(paused, context);
  assert.equal(result.status, "pending");
  assert.equal(calls.length, pausedCount, "restart passes the edited partial recipient without sending old or new media");
  clock.setTime(clock.getTime() + 8000);
  result = await createTouchWorkflow(config).runWorkflowStep(paused, context);
  assert.equal(result.status, "completed");
  assert.deepEqual(calls.slice(pausedCount).map(call => call.kind), ["text", "image"]);
  assert.match(calls[pausedCount].message, /新介绍/);
  assert.equal(calls[pausedCount + 1].imageId, replacementImage, "the next recipient uses the replacement without the old link");
  const finalEditedState = JSON.parse(fs.readFileSync(path.join(pausedDir, "touch_task.json"), "utf8"));
  assert.equal(finalEditedState.results[0].status, "partial_sent_skipped", "multiple edits and restart retain the partial skip, not a false full-send result");
  assert.equal(retrySkippedResults(finalEditedState, [contact.id]).ok, false, "direct retry cannot override the partial skip");

  pauseAfterText = true;
  const allReceipts = { ...record, id: crypto.randomUUID(), payload };
  await workflow.runWorkflowStep(allReceipts, context);
  const allReceiptsFile = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(allReceipts.id).digest("hex"), "touch_task.json");
  const allReceiptsState = JSON.parse(fs.readFileSync(allReceiptsFile, "utf8"));
  for (const part of allReceiptsState.results[0].message_parts) part.status = "sent_verified";
  fs.writeFileSync(allReceiptsFile, JSON.stringify(allReceiptsState));
  allReceipts.payload = workflow.updateWorkflowTask(allReceipts.id, { ...payload, script: "更新后的介绍" }, payload);
  assert.equal(JSON.parse(fs.readFileSync(allReceiptsFile, "utf8")).results[0].status, "sent_verified", "a full set of verified receipts cannot be mislabeled as a partial skip after an interrupted index update");
  enabled = true; pauseAfterText = false;
  const beforeCompletedResume = calls.length;
  assert.equal((await createTouchWorkflow(config).runWorkflowStep(allReceipts, context)).status, "completed");
  assert.equal(calls.length, beforeCompletedResume, "fully verified contacts do not resend after editing and restart");

  const intervalPayload = createTouchWorkflow(config).prepareWorkflowTask({ script: "这是一条间隔测试话术", contactIds: [contact.id, secondContact.id] });
  const intervalRecord = { id: crypto.randomUUID(), payload: intervalPayload, progress: { done: 0 }, status: "running" };
  result = await createTouchWorkflow(config).runWorkflowStep(intervalRecord, context);
  assert.equal(result.status, "pending");
  assert.equal(result.retryAfterMs, 5000, "a verified contact must expose its exact safety interval to the unified scheduler");
  assert.equal(result.waitingReason, "touch_safety_interval");
  assert.equal(result.result.nextEligibleAt, new Date(clock.getTime() + 5000).toISOString());

  const verifiedResult = { ok: true, state: { real_send_status: "sent_verified" } };
  {
    // The probe never finishes on image 1. An old success after resumption
    // must not authorize a second send or apply to a different step.
    const { createWechatResponseGuard } = require("./wechat-response-guard.cjs");
    const sent = [];
    let mode = "timeout", late, pause, blockedSignal, probing;
    const checkWechatResponse = createWechatResponseGuard({
      timeoutMs: 50, pause: reason => { pause = queue.pause(reason); },
      probe: ({ signal }) => {
        if (!sent.length || mode === "ready") return "ready";
        blockedSignal = signal;
        if (mode === "cancel") { probing(); return new Promise(() => {}); }
        return new Promise(resolve => { late = resolve; });
      }
    });
    const engine = createTouchWorkflow({ ...config, checkWechatResponse, execute: async input => {
      sent.push(input.image ? "image" : input.message.startsWith("https") ? "link" : "text");
      return verifiedResult;
    } });
    const dir = path.join(root, "guarded-queue");
    const queue = require("./wechat-workflow.cjs").createWechatWorkflowController({
      rootDir: dir, activeTouchDir: root, autoReplyDir: path.join(dir, "reply"), momentsDir: path.join(dir, "moments"),
      autoSchedule: false, getAccount: () => contact.wechatAccountId, executors: { touch: {
        prepareWorkflowTask: () => payload, runWorkflowStep: engine.runWorkflowStep
      } }
    });
    const added = await queue.addTask({ type: "touch", payload });
    await queue.start();
    await queue.tick();
    await pause;
    const paused = queue.status();
    assert.equal(paused.phase, "paused");
    assert.equal(paused.error, "微信暂时没有响应，任务已暂停，已确认的内容不会重发");
    assert.equal(paused.tasks[0].status, "pending");
    assert.equal(blockedSignal.aborted, true);
    const checkpoint = JSON.parse(fs.readFileSync(taskFile(added.task.id))).results[0];
    assert.deepEqual(checkpoint.message_parts.map(p => p.status), ["sent_verified", "not_attempted", "pending"]);
    await queue.tick();
    assert.deepEqual(sent, ["text"]);
    mode = "cancel";
    const started = new Promise(resolve => { probing = resolve; });
    await queue.start();
    const waiting = queue.tick();
    const watchdog = setTimeout(() => assert.fail("second probe never started"), 2000);
    try { await started; } finally { clearTimeout(watchdog); }
    late("ready");
    await new Promise(setImmediate);
    assert.equal(queue.status().enabled, true);
    assert.equal(blockedSignal.aborted, false);
    assert.deepEqual(sent, ["text"], "late success cannot advance the new run");
    await queue.pause();
    await waiting;
    assert.equal(blockedSignal.aborted, true);
    assert.equal(queue.status().error, "");
    assert.deepEqual(sent, ["text"]);
    mode = "ready";
    await queue.start();
    await queue.tick();
    assert.deepEqual(sent, ["text", "image", "link"]);
    assert.equal(queue.status().tasks[0].status, "completed");
    await queue.dispose();
  }
  {
    // An overlay steals image 1's search. No polling retries and no replay of the verified text.
    const sent = [];
    let covered = true, blocked = 0;
    const engine = createTouchWorkflow({ ...config, execute: async input => {
      if (covered && input.image) {
        blocked++;
        return { ok: false, send_attempted: false, blocked_reason: "wechat_window_not_foreground",
          safety_diagnostics: { foreground_external: true, foreground_process: "media_container", foreground_class: "MockOverlay", title: "never-copy" } };
      }
      sent.push(input.image ? "image" : input.message.startsWith("https") ? "link" : "text");
      return verifiedResult;
    } });
    const dir = path.join(root, "covered-queue");
    const queue = require("./wechat-workflow.cjs").createWechatWorkflowController({
      rootDir: dir, activeTouchDir: root, autoReplyDir: path.join(dir, "reply"), momentsDir: path.join(dir, "moments"),
      autoSchedule: false, getAccount: () => contact.wechatAccountId,
      executors: { touch: { prepareWorkflowTask: () => payload, runWorkflowStep: engine.runWorkflowStep } }
    });
    await queue.addTask({ type: "touch", payload });
    await queue.start(); await queue.tick(); await new Promise(setImmediate); await queue.tick();
    assert.equal(queue.status().phase, "paused");
    assert.match(queue.status().error, /media_container 挡住了微信/);
    assert.equal(queue.status().pauseNotice.kind, "window", "a covered WeChat can simply be continued");
    assert.equal(queue.status().tasks[0].status, "pending");
    assert.deepEqual([blocked, ...sent], [1, "text"]);
    covered = false;
    await queue.start(); await queue.tick();
    assert.deepEqual(sent, ["text", "image", "link"]);
    assert.equal(queue.status().tasks[0].status, "completed");
    await queue.dispose();
  }
  const missingSearch = { ok: false, send_attempted: false, blocked_reason: "exact_search_result_not_found" };
  const lostReceipt = { ok: false, send_attempted: true, blocked_reason: "send_not_verified" };
  {
    const sent = [];
    const edited = { ...intervalRecord, id: crypto.randomUUID(), payload: { ...intervalPayload, imageIds: [imageId] } };
    const editWorkflow = createTouchWorkflow({ ...config, execute: async input => {
      if (input.image) return missingSearch;
      sent.push(input.contactId);
      return verifiedResult;
    } });
    const initial = await editWorkflow.runWorkflowStep(edited, context);
    assert.equal(initial.progress.done, 1);
    edited.payload = editWorkflow.updateWorkflowTask(edited.id, intervalPayload, edited.payload, initial.progress);
    assert.equal((await editWorkflow.runWorkflowStep(edited, context)).status, "completed");
    assert.deepEqual(sent, [contact.id, secondContact.id], "editing out media must not replay the first text");
    assert.equal(editWorkflow.retrySkippedWorkflowTask(edited, [contact.id]).blocked_reason, "retry_skipped_partial_sent_forbidden");
  }
  for (const confirmed of [true, null]) {
    let attempts = 0;
    const item = { ...intervalRecord, id: crypto.randomUUID() };
    const runner = createTouchWorkflow({ ...config, receipts: { confirmSent: () => confirmed }, execute: async () =>
      ++attempts === 1 ? missingSearch : lostReceipt });
    await runner.runWorkflowStep(item, context);
    const retried = await runner.runWorkflowStep(item, context);
    assert.equal(retried.result.autoRetryQueued, 1);
    assert.equal(retried.retryAfterMs, 5000);
    assert.equal((await runner.runWorkflowStep(item, context)).waitingReason, "touch_safety_interval");
    assert.equal(attempts, 2, "an end-of-list recheck cannot bypass spacing");
  }
  {
    const item = { ...intervalRecord, id: crypto.randomUUID(), payload: { ...intervalPayload, imageIds: [imageId] } };
    let checkpoint;
    const runner = createTouchWorkflow({ ...config, execute: async input => {
      input.onTransition("sent_verified");
      if (input.image) checkpoint = fs.readFileSync(taskFile(item.id));
      return verifiedResult;
    } });
    await runner.runWorkflowStep(item, context);
    fs.writeFileSync(taskFile(item.id), checkpoint);
    const resumed = await createTouchWorkflow(config).runWorkflowStep(item, context);
    assert.equal(resumed.progress.verifiedSent, 1);
    assert.equal(resumed.retryAfterMs, 5000, "the last part and the next deadline survive a crash together");
  }
  for (const elapsed of [0, 2_000, 10_000]) {
    const item = { ...record, id: crypto.randomUUID(), payload: { ...payload, imageIds: [imageId, "b".repeat(64)], link: "" } };
    let tick = clock.getTime(), running = true, images = 0;
    const observed = [];
    const resumeOptions = { ...config, now: () => new Date(tick),
      receipts: { confirmSent: (_, since, part) => { observed.push([since, part.imageNumber]); return part.imageNumber === 1; } },
      execute: async input => {
        if (!input.image) return verifiedResult;
        if (++images === 1) { running = false; return verifiedResult; }
        input.onTransition("prepared");
        return lostReceipt;
      } };
    await createTouchWorkflow(resumeOptions).runWorkflowStep(item, { isEnabled: () => running });
    tick += elapsed;
    const final = await createTouchWorkflow(resumeOptions).runWorkflowStep(item, context);
    assert.deepEqual(observed, [[Math.floor(tick / 1000), elapsed ? 1 : 2]], "one image receipt cannot confirm two attempts inside the same second");
    assert.equal(final.progress.verifiedSent, elapsed ? 1 : 0);
    assert.equal(images, 2);
  }
  {
    const item = { ...record, id: crypto.randomUUID() };
    let attempts = 0;
    const isolated = createTouchWorkflow({ ...config, execute: async () => {
      attempts++;
      return { ok: false, send_attempted: false, blocked_reason: "wechat_search_network_lookup_misclick", landing_recovered: false };
    } });
    assert.equal((await isolated.runWorkflowStep(item, context)).status, "needs_attention");
    assert.equal(isolated.canRetryWorkflowTask(item, item.payload), false);
    assert.equal((await isolated.runWorkflowStep(item, context)).status, "needs_attention");
    assert.equal(attempts, 1, "a paused multipart task cannot retry a quarantined search");
  }
  {
    const item = { ...record, id: crypto.randomUUID() };
    const runner = createTouchWorkflow({ ...config, execute: async input => {
      if (input.image) return { ok: false, send_attempted: false, blocked_reason: "wechat_send_point_obscured" };
      input.onTransition("prepared");
      return lostReceipt;
    } });
    const stages = [];
    await runner.runWorkflowStep(item, context);
    const waiting = await runner.runWorkflowStep(item, { ...context, onProgress: p => stages.push(p) });
    assert.equal(waiting.recovery.textSent, false, "an assumed send is protected but not verified");
    assert.ok(stages.some(p => p.partKind === "image" && !p.textSent && !p.verifiedParts));
  }

  loginRequired = true;
  const textWorkflow = createTouchWorkflow(config);
  const textPayload = textWorkflow.prepareWorkflowTask({ script: "纯文字登录恢复测试", contactIds: [contact.id] });
  const textRecord = { id: crypto.randomUUID(), payload: textPayload, progress: { done: 0 }, status: "running" };
  const beforeLoginInterruption = calls.length;
  result = await textWorkflow.runWorkflowStep(textRecord, context);
  assert.equal(result.status, "pending");
  assert.equal(result.waitingReason, "wechat_login_wait", "a logged-out WeChat waits for login (2026-11-15)");
  assert.equal(result.retryAfterMs, 30000);

  assert.equal(result.result.deliveryStatus, "not_attempted");
  assert.equal(calls.length, beforeLoginInterruption + 1);
  assert.equal(textWorkflow.canRetryWorkflowTask(textRecord, textPayload), false, "an environment wait stays scheduled and needs no manual retry action");
  const textTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(textRecord.id).digest("hex"));
  const persistedTextTask = JSON.parse(fs.readFileSync(path.join(textTaskDir, "touch_task.json"), "utf8"));
  assert.equal(persistedTextTask.results[0].send_attempted, false, "a safe login block must persist an explicit not-attempted receipt");
  const safeTextRow = { status: "generated", retry_blocked: false, send_attempted: false };
  assert.equal(canContinueTouchResult(safeTextRow, false), true);
  assert.equal(canContinueTouchResult({ ...safeTextRow, retry_blocked: "false" }, false), false, "non-boolean retry gates fail closed");
  assert.equal(canContinueTouchResult({ ...safeTextRow, message_parts: null }, false), false, "malformed text sequence state fails closed");
  assert.equal(canContinueTouchResult(safeTextRow, true), false, "missing multipart ledger fails closed");
  loginRequired = false;
  const beforeTextResume = calls.length;
  result = await createTouchWorkflow(config).runWorkflowStep(textRecord, context);
  assert.equal(result.status, "completed");
  assert.equal(calls.length, beforeTextResume + 1, "resuming a text-only pre-send interruption sends exactly once");

  loginRequired = true;
  const cappedWorkflow = createTouchWorkflow(config);
  const cappedPayload = cappedWorkflow.prepareWorkflowTask({ script: "环境恢复上限测试", contactIds: [contact.id] });
  const cappedRecord = { id: crypto.randomUUID(), payload: cappedPayload, progress: { done: 0 }, status: "running" };
  result = await cappedWorkflow.runWorkflowStep(cappedRecord, context);
  assert.equal(result.waitingReason, "wechat_login_wait");
  // Unlike other environment causes (skipped after ten minutes), a logged-out WeChat keeps the
  // contact waiting until the customer logs in, then it goes on by itself (user decision 2026-11-15).
  clock.setTime(clock.getTime() + 3 * 60 * 60_000);
  result = await cappedWorkflow.runWorkflowStep(cappedRecord, context);
  assert.equal(result.status, "pending", "hours later the contact is still waiting, not skipped");
  assert.equal(result.waitingReason, "wechat_login_wait");
  const cappedTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(cappedRecord.id).digest("hex"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(cappedTaskDir, "touch_task.json"), "utf8")).results[0].status, "generated");
  loginRequired = false;
  result = await cappedWorkflow.runWorkflowStep(cappedRecord, context);
  assert.equal(result.status, "completed", "after login the waiting contact is sent");
  assert.equal(JSON.parse(fs.readFileSync(path.join(cappedTaskDir, "touch_task.json"), "utf8")).results[0].status, "sent_verified");

  searchUnavailable = true;
  const skipWorkflow = createTouchWorkflow(config);
  const skipPayload = skipWorkflow.prepareWorkflowTask({ script: "搜索结果跳过测试", contactIds: [contact.id, secondContact.id] });
  const skipRecord = { id: crypto.randomUUID(), payload: skipPayload, progress: { done: 0 }, status: "running" };
  result = await skipWorkflow.runWorkflowStep(skipRecord, context);
  assert.equal(result.status, "pending", "明确的搜索无结果应跳过当前联系人并继续任务");
  assert.equal(result.progress.done, 1);
  assert.equal(result.result.skipped, true);
  const skipTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(skipRecord.id).digest("hex"));
  const skippedTask = JSON.parse(fs.readFileSync(path.join(skipTaskDir, "touch_task.json"), "utf8"));
  assert.equal(skippedTask.results[0].status, "identity_skipped");
  assert.deepEqual(Object.keys(skippedTask.results[0].skip_record), ["contactId", "displayName", "index", "reasonCode", "ruleId", "blockedReason", "at", "traceId", "identityLogic"]);
  assert.equal(skippedTask.results[0].skip_record.reasonCode, "exact_search_result_not_found");
  searchUnavailable = false;
  // 发完后续联系人后，列表末尾会自动把跳过的人再试一轮（2026-11-15），这次能找到就发出。
  for (let step = 0; step < 6 && result.status !== "completed"; step++) { clock.setTime(clock.getTime() + 10_000); result = await createTouchWorkflow(config).runWorkflowStep(skipRecord, context); }
  assert.equal(result.status, "completed", "跳过无结果联系人后仍应完成后续联系人");
  assert.equal(JSON.parse(fs.readFileSync(path.join(skipTaskDir, "touch_task.json"), "utf8")).results[0].status, "sent_verified",
    "末尾自动再试一轮时，之前搜不到的人这次发出");

  searchIdentityUnverified = true;
  const unverifiedWorkflow = createTouchWorkflow(config);
  const unverifiedPayload = unverifiedWorkflow.prepareWorkflowTask({ script: "搜索身份不明隔离测试", contactIds: [contact.id, secondContact.id] });
  const unverifiedRecord = { id: crypto.randomUUID(), payload: unverifiedPayload, progress: { done: 0 }, status: "running" };
  result = await unverifiedWorkflow.runWorkflowStep(unverifiedRecord, context);
  assert.equal(result.status, "pending", "搜索结果身份未确认且明确未发送时应先恢复重试");
  assert.equal(result.progress.done, 0, "第一次 OCR 身份波动不能立即跳过联系人");
  assert.equal(result.waitingReason, "wechat_identity_recovery");
  assert.equal(result.retryAfterMs, 2_000, "身份恢复只等一次，2 秒");
  // 用户 2026-11-07：失败只重试一次，还不行就跳过，接着发下一个。
  result = await unverifiedWorkflow.runWorkflowStep(unverifiedRecord, context);
  assert.equal(result.status, "pending", "重试一次仍失败就隔离当前联系人并继续任务");
  assert.equal(result.progress.done, 1);
  assert.equal(result.result.skipped, true);
  const unverifiedTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(unverifiedRecord.id).digest("hex"));
  const unverifiedTask = JSON.parse(fs.readFileSync(path.join(unverifiedTaskDir, "touch_task.json"), "utf8"));
  assert.equal(unverifiedTask.results[0].status, "identity_skipped");
  assert.equal(unverifiedTask.results[0].skip_record.reasonCode, "search_result_identity_unverified");
  assert.ok(unverifiedTask.results[0].skip_record.traceId, "workflow skips must reuse the existing contact-send diagnostic trace");
  assert.equal(unverifiedTask.results[1].status, "pending", "后续联系人不能被连带跳过");
  searchIdentityUnverified = false;
  result = await createTouchWorkflow(config).runWorkflowStep(unverifiedRecord, context);
  assert.equal(result.result?.autoRetryQueued, 1, "后续联系人发完后，末尾自动把跳过的人再试一轮（2026-11-15）");
  // 这一轮仍认不准：再跳过一次就结束，不会有第三轮。
  searchIdentityUnverified = true;
  for (let step = 0; step < 6 && result.status !== "completed"; step++) { clock.setTime(clock.getTime() + 10_000); result = await createTouchWorkflow(config).runWorkflowStep(unverifiedRecord, context); }
  searchIdentityUnverified = false;
  assert.equal(result.status, "completed", "隔离未确认搜索结果后仍应完成后续联系人");
  assert.equal(JSON.parse(fs.readFileSync(path.join(unverifiedTaskDir, "touch_task.json"), "utf8")).results[0].status, "identity_skipped");

  networkLookupMisclick = true;
  const poisonedWorkflow = createTouchWorkflow(config);
  const poisonedPayload = poisonedWorkflow.prepareWorkflowTask({ script: "网络查找误点止损测试", contactIds: [contact.id, secondContact.id] });
  const poisonedRecord = { id: crypto.randomUUID(), payload: poisonedPayload, progress: { done: 0 }, status: "running" };
  const poisonCallsBefore = calls.length;
  result = await poisonedWorkflow.runWorkflowStep(poisonedRecord, context);
  assert.equal(result.status, "pending", "confirmed network lookup misclick must skip only the current contact");
  assert.equal(result.progress.done, 1);
  assert.equal(calls.length, poisonCallsBefore + 1, "a confirmed misclick stops after its first attempt");
  const poisonedTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(poisonedRecord.id).digest("hex"));
  const poisonedTask = JSON.parse(fs.readFileSync(path.join(poisonedTaskDir, "touch_task.json"), "utf8"));
  assert.equal(poisonedTask.results[0].status, "identity_skipped");
  assert.deepEqual(poisonedTask.results[0].poisoned, {
    reason_code: "wechat_search_network_lookup_misclick",
    candidate_fingerprint: "huatengcangku-fixture",
    candidate_mode: "exact_wechat_id_local_visual",
    recovered: true,
    at: clock.toISOString()
  });
  assert.equal(poisonedTask.results[0].skip_record.reasonCode, "wechat_search_network_lookup_misclick");
  networkLookupMisclick = false;
  result = await createTouchWorkflow(config).runWorkflowStep(poisonedRecord, context);
  assert.equal(result.status, "completed", "poisoning one candidate must not block later contacts");
  const poisonedRetry = poisonedWorkflow.retrySkippedWorkflowTask(poisonedRecord, [contact.id]);
  assert.equal(poisonedRetry.ok, false, "a poisoned candidate must never be retried within the same task");
  assert.equal(poisonedRetry.blocked_reason, "retry_skipped_poisoned_forbidden");
  const mixedRetryTask = JSON.parse(fs.readFileSync(path.join(poisonedTaskDir, "touch_task.json"), "utf8"));
  mixedRetryTask.results[1].status = "identity_skipped";
  assert.equal(retrySkippedResults(mixedRetryTask, [secondContact.id]).ok, false, "a skip label cannot override a verified send");
  const safeSkip = { id: secondContact.id, status: "identity_skipped", send_attempted: false };
  mixedRetryTask.results[1] = { ...safeSkip };
  mixedRetryTask.results[1].skip_record = { contactId: mixedRetryTask.results[1].id, displayName: "安全跳过", index: 1, reasonCode: "search_result_identity_unverified" };
  mixedRetryTask.status = "completed";
  const mixedSummary = skippedTaskSummary(mixedRetryTask);
  assert.equal(mixedSummary.records[0].retryable, false);
  assert.equal(mixedSummary.records[0].retry_blocked_reason, "retry_skipped_poisoned_forbidden");
  assert.equal(mixedSummary.records[1].retryable, true);
  const mixedRetry = retrySkippedResults(mixedRetryTask);
  assert.equal(mixedRetry.ok, true, "bulk retry must keep safe contacts moving when a poisoned row is present");
  assert.equal(mixedRetry.retriedCount, 1);
  assert.equal(mixedRetry.excludedCount, 1);
  assert.deepEqual(mixedRetry.excludedReasons, { retry_skipped_poisoned_forbidden: 1 });
  assert.equal(mixedRetry.task.results[0].status, "identity_skipped");
  assert.equal(mixedRetry.task.results[1].status, "generated");
  // 用户 2026-11-07：同样的识别方式下被跳过的联系人，「全部重试」结果必然一样，不再重新加入；
  // 识别方式更新后（旧记录）照常加入；手动单独勾选的仍可重试。
  const { IDENTITY_LOGIC_VERSION } = require("../../rpa/active_touch/touch_task_state.cjs");
  const unchangedTask = JSON.parse(fs.readFileSync(path.join(poisonedTaskDir, "touch_task.json"), "utf8"));
  unchangedTask.results[1] = { ...safeSkip };
  unchangedTask.results[1].skip_record = { contactId: unchangedTask.results[1].id, displayName: "认不准", index: 1,
    reasonCode: "search_result_not_opened", identityLogic: IDENTITY_LOGIC_VERSION };
  unchangedTask.status = "completed";
  assert.equal(skippedTaskSummary(unchangedTask).records[1].bulk_retryable, false);
  assert.equal(skippedTaskSummary(unchangedTask).records[1].retryable, true, "it can still be picked by hand");
  const unchangedBulk = retrySkippedResults(JSON.parse(JSON.stringify(unchangedTask)));
  assert.equal(unchangedBulk.ok, false, "retry all must not re-run a contact whose result cannot change");
  assert.equal(unchangedBulk.excludedReasons.retry_skipped_identity_unchanged, 1);
  assert.match(unchangedBulk.error, /判断方式没变/u);
  const handPicked = retrySkippedResults(JSON.parse(JSON.stringify(unchangedTask)), [unchangedTask.results[1].id]);
  assert.equal(handPicked.ok, true, "a contact picked by hand is retried");
  assert.equal(handPicked.task.results[1].status, "generated");
  // 2026-11-17: the version was a hand-kept date ("2026-11-15.1") that 1.3.21 and 1.3.27 never
  // bumped, so 600 skipped contacts could not be put back. It is now the hash of the recognition
  // code: a record from that date is retryable again, and any change of that code frees records.
  {
    const { identityLogicVersion } = require("../../rpa/active_touch/touch_task_state.cjs");
    assert.match(IDENTITY_LOGIC_VERSION, /^code-[0-9a-f]{16}$/u);
    const oldRecordTask = JSON.parse(JSON.stringify(unchangedTask));
    oldRecordTask.results[1].skip_record.identityLogic = "2026-11-15.1";
    assert.equal(skippedTaskSummary(oldRecordTask).records[1].bulk_retryable, true, "skips under the old hand-kept version come back");
    assert.equal(retrySkippedResults(oldRecordTask).ok, true);
    const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-identity-logic-"));
    try {
      fs.writeFileSync(path.join(codeDir, "a.cjs"), "const title = 1;\r\n");
      const before = identityLogicVersion(["a.cjs"], codeDir);
      fs.writeFileSync(path.join(codeDir, "a.cjs"), "const title = 1;\n");
      assert.equal(identityLogicVersion(["a.cjs"], codeDir), before, "line endings do not change the version");
      fs.writeFileSync(path.join(codeDir, "a.cjs"), "const title = 2;\n");
      assert.notEqual(identityLogicVersion(["a.cjs"], codeDir), before, "a change of the recognition code changes the version");
      assert.equal(identityLogicVersion(["missing.cjs"], codeDir), "", "unreadable code never blocks a retry");
      // A change outside the code that still changes who is recognised (1.3.38: the title reader
      // reachable on customer computers) is a named revision and frees earlier skips too.
      const unrevised = identityLogicVersion(["a.cjs"], codeDir, []);
      assert.notEqual(identityLogicVersion(["a.cjs"], codeDir, ["title-reader-short-launch"]), unrevised);
      // The version records actually carry includes the revision (what frees the field skips).
      const states = require("../../rpa/active_touch/touch_task_state.cjs");
      assert.equal(states.IDENTITY_LOGIC_VERSION, identityLogicVersion());
      assert.notEqual(states.IDENTITY_LOGIC_VERSION, identityLogicVersion(undefined, undefined, []), "the default version includes the named revisions");
    } finally {
      fs.rmSync(codeDir, { recursive: true, force: true });
    }
  }

  const completedUnverified = JSON.parse(fs.readFileSync(path.join(unverifiedTaskDir, "touch_task.json"), "utf8"));
  const completedUnverifiedBytes = fs.readFileSync(path.join(unverifiedTaskDir, "touch_task.json"), "utf8");
  const protectedWorkflowRetry = unverifiedWorkflow.retrySkippedWorkflowTask(unverifiedRecord, [completedUnverified.results[1].id]);
  assert.equal(protectedWorkflowRetry.ok, false, "a verified workflow row must never enter retry-skipped");
  assert.equal(fs.readFileSync(path.join(unverifiedTaskDir, "touch_task.json"), "utf8"), completedUnverifiedBytes);
  const workflowBinding = fs.readFileSync(path.join(unverifiedTaskDir, "workflow-binding.json"), "utf8");
  const retriedWorkflow = unverifiedWorkflow.retrySkippedWorkflowTask(unverifiedRecord, [completedUnverified.results[0].id]);
  assert.equal(retriedWorkflow.ok, true);
  assert.equal(retriedWorkflow.task.current_index, 0);
  assert.equal(retriedWorkflow.task.results[0].status, "generated");
  assert.equal(fs.readFileSync(path.join(unverifiedTaskDir, "workflow-binding.json"), "utf8"), workflowBinding, "retrying a skipped row must preserve the frozen workflow binding");
  const callsBeforeWorkflowRetry = calls.length;
  result = await createTouchWorkflow(config).runWorkflowStep(unverifiedRecord, context);
  assert.equal(result.status, "pending");
  clock.setTime(clock.getTime() + 8000);
  result = await createTouchWorkflow(config).runWorkflowStep(unverifiedRecord, context);
  assert.equal(result.status, "completed");
  assert.equal(calls.length, callsBeforeWorkflowRetry + 1, "only the explicitly reset skipped workflow row may send again");

  externalInputBlocks = 1;
  const inputRecoveryWorkflow = createTouchWorkflow(config);
  const inputRecoveryPayload = inputRecoveryWorkflow.prepareWorkflowTask({ script: "发送前输入占用恢复测试", contactIds: [contact.id] });
  const inputRecoveryRecord = { id: crypto.randomUUID(), payload: inputRecoveryPayload, progress: { done: 0 }, status: "running" };
  result = await inputRecoveryWorkflow.runWorkflowStep(inputRecoveryRecord, context);
  assert.equal(result.status, "pending", "发送前的临时输入占用必须保持任务运行而不是全局停机");
  assert.equal(result.retryAfterMs, 30000);
  assert.equal(result.waitingReason, "wechat_environment_recovery");
  assert.equal(result.progress.done, 0, "临时占用不能跳过当前联系人");
  result = await inputRecoveryWorkflow.runWorkflowStep(inputRecoveryRecord, context);
  assert.equal(result.status, "completed", "输入恢复后应自动继续当前联系人并完成触达");

  // 用户 2026-11-07：失败只重试一次（3 秒），还不行就跳过当前联系人。
  recoverableFailures = 2;
  const boundedRecoveryWorkflow = createTouchWorkflow(config);
  const boundedRecoveryPayload = boundedRecoveryWorkflow.prepareWorkflowTask({ script: "明确未发送有界恢复测试", contactIds: [contact.id, secondContact.id] });
  const boundedRecoveryRecord = { id: crypto.randomUUID(), payload: boundedRecoveryPayload, progress: { done: 0 }, status: "running" };
  result = await boundedRecoveryWorkflow.runWorkflowStep(boundedRecoveryRecord, context);
  assert.equal(result.waitingReason, "wechat_pre_send_recovery");
  assert.equal(result.retryAfterMs, 3000);
  result = await boundedRecoveryWorkflow.runWorkflowStep(boundedRecoveryRecord, context);
  assert.equal(result.status, "pending", "one failed recovery must skip only the current contact");
  assert.equal(result.progress.done, 1);
  const boundedRecoveryDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(boundedRecoveryRecord.id).digest("hex"));
  const boundedRecoveryState = JSON.parse(fs.readFileSync(path.join(boundedRecoveryDir, "touch_task.json"), "utf8"));
  assert.equal(boundedRecoveryState.results[0].status, "pre_send_skipped");
  assert.equal(boundedRecoveryWorkflow.describeSkippedWorkflowTask(boundedRecoveryRecord).skipped_breakdown.pre_send, 1);
  const boundedCallsBeforeRound = calls.length;
  result = await boundedRecoveryWorkflow.runWorkflowStep(boundedRecoveryRecord, context);
  assert.equal(JSON.parse(fs.readFileSync(path.join(boundedRecoveryDir, "touch_task.json"), "utf8")).results[1].status, "sent_verified",
    "the skipped contact must not block later contacts");
  // Field 2026-11-17: about 500 contacts of one night were skipped before anything was sent. A
  // pre-send skip (nothing of the contact went out) gets the end-of-list round too.
  assert.equal(result.result?.autoRetryQueued, 1, "the pre-send skip is queued again at the end of the list");
  for (let step = 0; step < 6 && result.status !== "completed"; step++) { clock.setTime(clock.getTime() + 10_000); result = await boundedRecoveryWorkflow.runWorkflowStep(boundedRecoveryRecord, context); }
  assert.equal(result.status, "completed");
  assert.equal(JSON.parse(fs.readFileSync(path.join(boundedRecoveryDir, "touch_task.json"), "utf8")).results[0].status, "sent_verified",
    "the retried contact goes out once the cause is gone");
  assert.equal(calls.length, boundedCallsBeforeRound + 2, "each contact is sent exactly once");

  // The retry round with the cause still there: after 5 retried contacts fail the same way in a
  // row, the rest of the round is closed instead of hours of recovery; nothing is ever sent twice
  // and no second field report is made for a contact already reported.
  {
    const roundContacts = Array.from({ length: 8 }, (_, index) => ({ ...contact, id: `round-${index}`, wxid: `round-${index}`,
      wechatId: `round-id-${index}`, name: `轮次客户${index}`, remark: `轮次客户${index}`, nickname: `轮次${index}` }));
    const roundConfig = { ...config, readContacts: () => [...config.readContacts(), ...roundContacts] };
    let roundFailing = true;
    let roundSends = 0;
    const roundWorkflow = createTouchWorkflow({ ...roundConfig, execute: async (...args) => {
      if (roundFailing) return { ok: false, send_attempted: false, blocked_reason: "message_input_failed_message_input_target_not_owned_attempts_2" };
      roundSends += 1;
      return config.execute(...args);
    } });
    const roundPayload = roundWorkflow.prepareWorkflowTask({ script: "末尾再试上限测试", contactIds: roundContacts.map((row) => row.id) });
    const roundRecord = { id: crypto.randomUUID(), payload: roundPayload, progress: { done: 0 }, status: "running" };
    const roundDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(roundRecord.id).digest("hex"));
    const roundTask = () => JSON.parse(fs.readFileSync(path.join(roundDir, "touch_task.json"), "utf8"));
    // Contact 0 goes out first, so the early-failure pause does not apply (mid-run failure).
    roundFailing = false;
    result = await roundWorkflow.runWorkflowStep(roundRecord, context);
    roundFailing = true;
    const reports = [];
    const stopReports = require("./diagnostics.cjs").diagnostics().subscribe((entry) => {
      if (entry.module === "active_touch" && /^touch_skipped/u.test(String(entry.code || ""))) reports.push(entry.code);
    });
    let queued = 0;
    for (let step = 0; step < 80 && result.status !== "completed"; step++) {
      clock.setTime(clock.getTime() + 10_000);
      result = await roundWorkflow.runWorkflowStep(roundRecord, context);
      if (result.result?.autoRetryQueued) queued = result.result.autoRetryQueued;
    }
    stopReports();
    assert.equal(result.status, "completed");
    assert.equal(queued, 7, "the seven pre-send skips are queued once");
    const rows = roundTask().results;
    assert.equal(rows[0].status, "sent_verified");
    assert.ok(rows.slice(1).every((row) => row.status === "pre_send_skipped" && row.send_attempted === false), "nothing else was sent");
    assert.equal(rows.filter((row) => /没有再试/u.test(row.reason)).length, 2, "after five failed retries the last two are not tried again");
    assert.equal(reports.filter((code) => code.startsWith("touch_skipped_message_input")).length, 7, "each contact is reported once, not again in the round");
    assert.equal(roundSends, 1);
  }
  const boundedRetry = boundedRecoveryWorkflow.retrySkippedWorkflowTask(boundedRecoveryRecord, [contact.id]);
  assert.equal(boundedRetry.ok, false, "a contact that went out in the round is not retried again");

  const interruptedWorkflow = createTouchWorkflow(config);
  const interruptedPayload = interruptedWorkflow.prepareWorkflowTask({ script: "发送前中断恢复测试", contactIds: [contact.id] });
  const interruptedRecord = { id: crypto.randomUUID(), payload: interruptedPayload, progress: { done: 0 }, status: "running" };
  const interruptedDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(interruptedRecord.id).digest("hex"));
  fs.mkdirSync(path.join(interruptedDir, "contacts.json"), { recursive: true });
  const beforeInterruptedCalls = calls.length;
  result = await interruptedWorkflow.runWorkflowStep(interruptedRecord, context);
  assert.equal(result.status, "needs_attention", "a pre-sending write failure is surfaced to the scheduler");
  assert.equal(calls.length, beforeInterruptedCalls, "the sender was never called");
  fs.rmdirSync(path.join(interruptedDir, "contacts.json"));
  const restartedWorkflow = createTouchWorkflow(config);
  assert.equal(restartedWorkflow.canRetryWorkflowTask(interruptedRecord, interruptedPayload), true,
    "restart must reconcile a running task whose current row never reached sending");
  const interruptedState = JSON.parse(fs.readFileSync(path.join(interruptedDir, "touch_task.json"), "utf8"));
  assert.match(interruptedState.pause_reason, /上次任务未完成/u);
  result = await restartedWorkflow.runWorkflowStep(interruptedRecord, context);
  assert.equal(result.status, "completed");
  assert.equal(calls.length, beforeInterruptedCalls + 1, "pre-sending recovery sends once after restart");

  const interruptedMultipart = createTouchWorkflow(config);
  const interruptedMultipartPayload = interruptedMultipart.prepareWorkflowTask({
    script: "多段发送前中断恢复测试", contactIds: [contact.id], imageIds: [imageId]
  });
  const interruptedMultipartRecord = { id: crypto.randomUUID(), payload: interruptedMultipartPayload, progress: { done: 0 }, status: "running" };
  const interruptedMultipartDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(interruptedMultipartRecord.id).digest("hex"));
  fs.mkdirSync(path.join(interruptedMultipartDir, "contacts.json"), { recursive: true });
  const beforeMultipartCalls = calls.length;
  result = await interruptedMultipart.runWorkflowStep(interruptedMultipartRecord, context);
  assert.equal(result.status, "needs_attention");
  assert.equal(calls.length, beforeMultipartCalls, "the pre-sending fault must happen before any multipart send");
  fs.rmdirSync(path.join(interruptedMultipartDir, "contacts.json"));
  const restartedMultipart = createTouchWorkflow(config);
  assert.equal(restartedMultipart.canRetryWorkflowTask(interruptedMultipartRecord, interruptedMultipartPayload), true,
    "a fresh multipart row must expose retry after restart");
  result = await restartedMultipart.runWorkflowStep(interruptedMultipartRecord, context);
  assert.equal(result.status, "completed");
  assert.deepEqual(calls.slice(beforeMultipartCalls).map((call) => call.kind), ["text", "image"],
    "multipart pre-sending recovery sends each part exactly once");

  // The fresh-row exception must never widen to a row that may already have gone out.
  const { loadTaskState, saveTaskState } = require("../../rpa/active_touch/touch_task_state.cjs");
  const possiblySentRows = [
    ["prepared", { status: "prepared" }],
    ["send_attempted null", { send_attempted: null }],
    ["retry_blocked missing", { retry_blocked: undefined }],
    ["text sent, image unknown", { message_parts: [{ kind: "text", status: "sent_verified" }, { kind: "image", status: "outcome_unknown" }] }]
  ];
  for (const [label, patch] of possiblySentRows) {
    const negativeWorkflow = createTouchWorkflow(config);
    const negativePayload = negativeWorkflow.prepareWorkflowTask({ script: `多段负例 ${label}`, contactIds: [contact.id], imageIds: [imageId] });
    const negativeRecord = { id: crypto.randomUUID(), payload: negativePayload, progress: { done: 0 }, status: "running" };
    const negativeDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(negativeRecord.id).digest("hex"));
    fs.mkdirSync(path.join(negativeDir, "contacts.json"), { recursive: true });
    await negativeWorkflow.runWorkflowStep(negativeRecord, context);
    fs.rmdirSync(path.join(negativeDir, "contacts.json"));
    const negativeTask = loadTaskState(negativeDir);
    negativeTask.status = "paused";
    negativeTask.phase = "preparing_batch";
    const negativeRow = negativeTask.results[0];
    Object.assign(negativeRow, { status: "generated", retry_blocked: false, send_attempted: false });
    delete negativeRow.message_parts;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete negativeRow[key];
      else negativeRow[key] = value;
    }
    saveTaskState(negativeDir, negativeTask);
    const beforeNegativeCalls = calls.length;
    const restartedNegative = createTouchWorkflow(config);
    assert.equal(restartedNegative.canRetryWorkflowTask(negativeRecord, negativePayload), false,
      `a possibly-sent multipart row (${label}) must not expose retry`);
    await restartedNegative.runWorkflowStep(negativeRecord, context);
    assert.equal(calls.length, beforeNegativeCalls, `a possibly-sent multipart row (${label}) must not be resent`);
  }

  const corruptFile = path.join(interruptedDir, "touch_task.json");
  fs.writeFileSync(corruptFile, "{bad json", "utf8");
  assert.equal(createTouchWorkflow(config).describeSkippedWorkflowTask(interruptedRecord), null,
    "display-only task inspection must fail closed without restoring a backup");
  assert.equal(fs.readFileSync(corruptFile, "utf8"), "{bad json", "display-only inspection must not write task state");

  // Field 2026-11-13/14: the first contact waited 26-36 s before WeChat was touched, with nothing
  // logged. Every preparation is timed; a slow one is a warning (it reaches feedback) with the stages.
  {
    let tick = 0;
    const slowNow = () => new Date(Date.parse("2026-11-14T09:00:00.000Z") + (tick++) * 4_000);
    const timings = [];
    const stopTimings = require("./diagnostics.cjs").diagnostics().subscribe((entry) => {
      if (entry.module === "active_touch" && entry.event === "prepare_timing") timings.push(entry);
    });
    const slowWorkflow = createTouchWorkflow({ ...config, now: slowNow, execute: async () => ({ ok: false, send_attempted: false, blocked_reason: "message_snapshot_unavailable" }) });
    const slowPayload = slowWorkflow.prepareWorkflowTask({ script: "准备计时测试", contactIds: [contact.id] });
    await slowWorkflow.runWorkflowStep({ id: crypto.randomUUID(), payload: slowPayload, progress: { done: 0 }, status: "running" }, context);
    stopTimings();
    assert.equal(timings.length, 1, "one timing record per prepared contact");
    assert.deepEqual([timings[0].level, timings[0].code], ["warn", "touch_prepare_slow"], "a preparation over 10 s is reported");
    for (const stage of ["task_ready_ms", "contacts_read_ms", "copy_ready_ms", "send_ready_ms"]) {
      assert.ok(Number.isFinite(timings[0].details[stage]), `the slow report says how long ${stage} took`);
    }
    assert.ok(timings[0].details.outside_copy_ms >= 10_000);
    if (Number.isFinite(timings[0].details.copy_started_ms)) {
      assert.equal(timings[0].details.outside_copy_ms,
        timings[0].details.send_ready_ms - (timings[0].details.copy_ready_ms - timings[0].details.copy_started_ms),
        "writing the copy with AI is not counted as a slow preparation");
    }
  }

  const genericFailureWorkflow = createTouchWorkflow({ ...config, execute: async () => ({
    ok: false, send_attempted: false, blocked_reason: "message_snapshot_unavailable", error: "发送前快照暂不可用"
  }) });
  const genericPayload = genericFailureWorkflow.prepareWorkflowTask({ script: "明确未发送恢复测试", contactIds: [contact.id, secondContact.id] });
  const genericRecord = { id: crypto.randomUUID(), payload: genericPayload, progress: { done: 0 }, status: "running" };
  const genericDiagnostics = [];
  const genericCapsules = [];
  const stopGenericDiagnostics = require("./diagnostics.cjs").diagnostics().subscribe((entry) => {
    if (entry.event === "workflow_contact_send.failed") genericDiagnostics.push(entry);
    // The polish fallback (no AI client in this test, 2026-11-27) is its own warning, not the skip under test.
    if (entry.module === "active_touch" && String(entry.code || "").startsWith("touch_") && entry.code !== "touch_polish_fallback") genericCapsules.push(entry);
  });
  result = await genericFailureWorkflow.runWorkflowStep(genericRecord, context);
  assert.equal(result.status, "pending");
  assert.equal(result.waitingReason, "wechat_pre_send_recovery");
  assert.equal(result.retryAfterMs, 3000); // one retry, then skip (user 2026-11-07)
  result = await genericFailureWorkflow.runWorkflowStep(genericRecord, context);
  stopGenericDiagnostics();
  assert.equal(result.status, "pending");
  assert.equal(result.progress.done, 1);
  assert.deepEqual(genericDiagnostics.map((entry) => entry.level), ["warn", "warn"],
    "the bounded pre-send path logs warnings; its final failure is recorded once by the passport");
  // Field 2026-11-05: the skipped contact left no capsule. Only the unsent outcome is an
  // error (the capsule trigger), carrying the recoveries that came before it.
  assert.deepEqual(genericCapsules.map((entry) => [entry.level, entry.code]), [["error", "touch_skipped_message_snapshot_unavailable"]],
    "recoveries stay warnings; the final skip reaches the field capsules once");
  assert.equal(genericCapsules[0].details.pre_send_recoveries, 2, "the capsule says how many recoveries were tried");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "workflow-tasks", crypto.createHash("sha256").update(genericRecord.id).digest("hex"), "touch_task.json"), "utf8")).results[0].status, "pre_send_skipped");

  let genericScreenshots = 0;
  const diagnosticLogger = require("./diagnostics.cjs").configureDiagnostics({ rootDir: path.join(root, "pre-send-diagnostics") });
  const realPassport = createTaskPassportStore({ rootDir: path.join(root, "pre-send-passport"),
    captureScreenshot: () => { genericScreenshots += 1; return Buffer.from("89504e470d0a1a0a", "hex"); } });
  const stopPassportObserver = diagnosticLogger.subscribe((entry) => realPassport.observeDiagnostic(entry));
  const realWorkflow = createTouchWorkflow({ ...config, passport: realPassport, execute: async () => ({
    ok: false, send_attempted: false, blocked_reason: "message_snapshot_unavailable"
  }) });
  const realPayload = realWorkflow.prepareWorkflowTask({ script: "护照接线测试", contactIds: [contact.id] });
  const realRecord = { id: crypto.randomUUID(), payload: realPayload, progress: { done: 0 }, status: "running" };
  await realWorkflow.runWorkflowStep(realRecord, context);
  assert.equal(genericScreenshots, 0, "bounded retries must not create passport attachments");
  await realWorkflow.runWorkflowStep(realRecord, context);
  assert.equal(genericScreenshots, 1, "the final pre-send skip creates exactly one passport failure attachment");
  stopPassportObserver();
  require("./diagnostics.cjs").configureDiagnostics({ rootDir: root });

  // A contact who deleted the user still empties the composer; WeChat's
  // friend-verification notice must turn the "sent" into undelivered, once.
  const noticeChecks = [];
  const noticeWorkflow = (undelivered) => createTouchWorkflow({ ...config,
    execute: async (options) => {
      fs.writeFileSync(path.join(options.baseDir, "state.json"), JSON.stringify({ window_pid: 4242, window_handle: "9191", message_input_point: { xRatio: 0.65, yRatio: 0.84 } }));
      return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
    },
    detectDeliveryNotice: async (window) => { noticeChecks.push(window); return undelivered === null ? { ok: false, reason: "delivery_notice_not_foreground" } : { ok: true, undelivered }; } });
  const unreachable = noticeWorkflow(true);
  const unreachableRecord = { id: crypto.randomUUID(), payload: unreachable.prepareWorkflowTask({ script: "被删好友检测", contactIds: [contact.id] }), progress: { done: 0 }, status: "running" };
  await unreachable.runWorkflowStep(unreachableRecord, context);
  const unreachableTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(unreachableRecord.id).digest("hex"));
  const unreachableRow = JSON.parse(fs.readFileSync(path.join(unreachableTaskDir, "touch_task.json"), "utf8")).results[0];
  assert.equal(noticeChecks.length, 1);
  assert.equal(noticeChecks[0].pid, 4242);
  assert.equal(noticeChecks[0].hWnd, "9191");
  assert.equal(unreachableRow.status, "recipient_unreachable_skipped", "a friend-verification notice is not a delivered message");
  assert.equal(unreachableRow.retry_blocked, true);
  assert.equal(unreachableRow.skip_record.reasonCode, "recipient_not_friend");
  const unreachableSummary = skippedTaskSummary(loadTaskState(unreachableTaskDir));
  assert.equal(unreachableSummary.breakdown.unreachable, 1);
  assert.equal(unreachableSummary.records[0].retryable, false, "the sent message must never be repeated");
  assert.equal(unreachableSummary.records[0].retry_blocked_reason, "retry_skipped_unreachable_forbidden");
  for (const unclear of [false, null]) {
    const delivered = noticeWorkflow(unclear);
    const deliveredRecord = { id: crypto.randomUUID(), payload: delivered.prepareWorkflowTask({ script: "正常送达", contactIds: [contact.id] }), progress: { done: 0 }, status: "running" };
    await delivered.runWorkflowStep(deliveredRecord, context);
    const deliveredRow = JSON.parse(fs.readFileSync(path.join(root, "workflow-tasks", crypto.createHash("sha256").update(deliveredRecord.id).digest("hex"), "touch_task.json"), "utf8")).results[0];
    assert.equal(deliveredRow.status, "sent_verified", "no notice, or an unreadable screen, keeps the verified send");
  }
  // 2026-11-17 (user decision): "被对方拒收" is a block, a friend-verification notice a deletion;
  // they are counted apart, remembered per WeChat account and skipped by later tasks.
  {
    const { createUnreachableRegistry } = require("./touch-unreachable.cjs");
    const registry = createUnreachableRegistry(root);
    for (const [kind, expectedReason, expectedCode] of [["blocked", "recipient_blocked", "recipient_blocked_before"], ["deleted", "recipient_deleted", "recipient_deleted_before"]]) {
      registry.release(contact);
      registry.release(secondContact);
      const kindWorkflow = createTouchWorkflow({ ...config,
        execute: async (options) => {
          fs.writeFileSync(path.join(options.baseDir, "state.json"), JSON.stringify({ window_pid: 4242, window_handle: "9191", message_input_point: { xRatio: 0.65, yRatio: 0.84 } }));
          return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
        },
        detectDeliveryNotice: async () => ({ ok: true, undelivered: true, kind }) });
      const kindRecord = { id: crypto.randomUUID(), payload: kindWorkflow.prepareWorkflowTask({ script: "拉黑删除检测", contactIds: [contact.id, secondContact.id] }), progress: { done: 0 }, status: "running" };
      await kindWorkflow.runWorkflowStep(kindRecord, context);
      const kindTaskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(kindRecord.id).digest("hex"));
      const kindRow = loadTaskState(kindTaskDir).results[0];
      assert.equal(kindRow.status, "recipient_unreachable_skipped");
      assert.equal(kindRow.unreachable_kind, kind);
      assert.equal(kindRow.skip_record.reasonCode, expectedReason, `${kind} is named as such`);
      assert.match(kindRow.reason, kind === "blocked" ? /拒收/u : /删除/u);
      assert.equal(skippedTaskSummary(loadTaskState(kindTaskDir)).breakdown[`unreachable_${kind}`], 1, `${kind} is counted apart`);
      assert.equal(registry.kindOf(contact), kind, "the contact is remembered for its WeChat account");
      assert.equal(registry.kindOf({ ...contact, wechatAccountId: "another_account" }), "", "never for another account");
      // A later task skips the contact from the start and says why; the summary names them.
      const readFileSync = fs.readFileSync;
      let reads = 0, laterPayload;
      try {
        fs.readFileSync = (file, ...args) => {
          if (file === registry.file) reads += 1;
          return readFileSync(file, ...args);
        };
        laterPayload = kindWorkflow.prepareWorkflowTask({ script: "下一次触达", contactIds: [contact.id, secondContact.id] });
      } finally { fs.readFileSync = readFileSync; }
      assert.equal(reads, 1, "load exclusions once per batch, never per contact");
      assert.deepEqual(laterPayload.contacts.map((item) => item.id), [secondContact.id], "a blocked or deleted contact is not touched again");
      assert.equal(laterPayload.excluded.find((entry) => entry.contact.id === contact.id)?.reason_code, expectedCode);
      const laterRecord = { id: crypto.randomUUID(), payload: laterPayload, progress: { done: 0 }, status: "running" };
      assert.equal(kindWorkflow.describeSkippedWorkflowTask(laterRecord).unreachable_summary[`${kind}_count`], 1, "before the task starts it already says who was skipped");
      await kindWorkflow.runWorkflowStep(laterRecord, context);
      const summary = kindWorkflow.describeSkippedWorkflowTask(laterRecord).unreachable_summary;
      assert.equal(summary[`${kind}_count`], summary[kind].length);
      assert.equal(summary[kind].filter((person) => person.found === "earlier").length, 1, "the one found earlier is named as found earlier");
      assert.equal(summary[kind].filter((person) => person.found === "this_task").length, 1, "and the one found now as found now");
      assert.throws(() => kindWorkflow.prepareWorkflowTask({ script: "只选这一位", contactIds: [contact.id] }), /此前都已拉黑或删除你/u,
        "a task of only such contacts says so instead of a generic error");
    }
    registry.release(contact);
    registry.release(secondContact);
    assert.equal(registry.kindOf(contact), "", "a contact added back can be let in again");
  }
  // 1.3.4 field (Win10 19042): the text bounced off a contact who is no longer a friend, then the image
  // step failed and the contact was filed as "partly sent". After the text, the notice ends the contact.
  for (const undelivered of [true, false]) {
    const checks = [], imageRuns = [];
    const multipartWorkflow = createTouchWorkflow({ ...config,
      execute: async (part) => {
        if (part.image) { imageRuns.push(part.image); part.onTransition?.("sent_verified"); return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } }; }
        fs.writeFileSync(path.join(part.baseDir, "state.json"), JSON.stringify({ window_pid: 4242, window_handle: "9191", message_input_point: { xRatio: 0.65, yRatio: 0.84 } }));
        part.onTransition?.("sent_verified");
        return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
      },
      detectDeliveryNotice: async (window) => { checks.push(window); return { ok: true, undelivered }; } });
    const multipartRecord = { id: crypto.randomUUID(), payload: multipartWorkflow.prepareWorkflowTask({ script: "文字加图片", contactIds: [contact.id], imageIds: [imageId] }), progress: { done: 0 }, status: "running" };
    await multipartWorkflow.runWorkflowStep(multipartRecord, context);
    const row = JSON.parse(fs.readFileSync(path.join(root, "workflow-tasks", crypto.createHash("sha256").update(multipartRecord.id).digest("hex"), "touch_task.json"), "utf8")).results[0];
    assert.equal(checks.length, undelivered ? 1 : 2, "a bounce after the text ends the contact; otherwise the notice is checked again at the end");
    if (undelivered) {
      assert.deepEqual(imageRuns, [], "no image is sent after the text bounced");
      assert.equal(row.status, "recipient_unreachable_skipped");
      assert.equal(row.skip_record.reasonCode, "recipient_not_friend");
      assert.equal(row.message_parts[0].status, "sent_verified");
      assert.equal(row.message_parts[1].status, "pending");
    } else {
      assert.equal(imageRuns.length, 1, "a friend still gets the image");
      assert.equal(row.status, "sent_verified");
    }
  }

  async function checkPassportWiring(name, reasonCode, contactIds, image = false) {
    let screenshots = 0;
    const logger = require("./diagnostics.cjs").configureDiagnostics({ rootDir: path.join(root, `diagnostics-${name}`) });
    const passport = createTaskPassportStore({ rootDir: path.join(root, `passport-${name}`),
      captureScreenshot: () => { screenshots += 1; return Buffer.from("89504e470d0a1a0a", "hex"); } });
    const unsubscribe = logger.subscribe((entry) => passport.observeDiagnostic(entry));
    const workflow = createTouchWorkflow({ ...config, readContacts: () => [contact, secondContact, thirdContact], passport,
      execute: async (part) => {
        if (image && !part.image) {
          part.onTransition("sent_verified");
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
        return { ok: false, send_attempted: false, blocked_reason: reasonCode,
          ...(reasonCode === "image_send_pre_click_timeout" ? { pre_send_retry_exhausted: true } : {}) };
      } });
    const payload = workflow.prepareWorkflowTask({ script: name, contactIds, ...(image ? { imageIds: [imageId] } : {}) });
    const record = { id: crypto.randomUUID(), payload, progress: { done: 0 }, status: "running" };
    try {
      let final;
      for (const id of contactIds) {
        final = await workflow.runWorkflowStep(record, context);
        if (reasonCode === "wechat_window_not_foreground") {
          assert.equal(final.waitingReason, "wechat_environment_recovery");
          clock.setTime(clock.getTime() + 10 * 60_000);
          final = await workflow.runWorkflowStep(record, context);
        } else if (reasonCode === "message_snapshot_unavailable") {
          assert.equal(final.waitingReason, "wechat_pre_send_recovery");
          final = await workflow.runWorkflowStep(record, context); // one retry, then skip
        }
        if (id !== contactIds.at(-1)) assert.equal(final.status, "pending");
      }
      assert.equal(screenshots, contactIds.length,
        `${name}: each final skip or circuit produces one passport attachment`);
      return final;
    } finally {
      unsubscribe();
      require("./diagnostics.cjs").configureDiagnostics({ rootDir: root });
    }
  }
  assert.equal((await checkPassportWiring("图片点击前超时", "image_send_pre_click_timeout", [contact.id], true)).status, "completed");
  // A text skipped before sending is queued for the end-of-list round (2026-11-17) instead of ending the run.
  assert.equal((await checkPassportWiring("环境耗尽", "wechat_window_not_foreground", [contact.id])).result?.autoRetryQueued, 1);
  // Three contacts failing for the same reason no longer stop the unattended run.
  assert.equal((await checkPassportWiring("连续同因跳过", "message_snapshot_unavailable",
    [contact.id, secondContact.id, thirdContact.id])).result?.autoRetryQueued, 3);

  const taskState = (record) => JSON.parse(fs.readFileSync(path.join(root, "workflow-tasks",
    crypto.createHash("sha256").update(record.id).digest("hex"), "touch_task.json"), "utf8"));
  const testFailure = async (reasonCode, options = {}) => {
    const attempts = [];
    const failures = [];
    const bills = [];
    let active = true;
    let liveContacts = [contact, secondContact, thirdContact, fourthContact];
    const localContext = { isEnabled: () => active };
    const localConfig = { ...config, readContacts: () => liveContacts,
      passport: { bindTrace() {}, recordEvent() {}, writeRunBill: (_module, _id, rows) => bills.push(rows),
        recordFailure: (_module, _id, failure) => failures.push(failure) },
      execute: async (part) => {
        const kind = part.image ? "image" : "text";
        attempts.push({ contactId: part.contactId, kind });
        const injected = options.resultForContact?.(part.contactId, part, kind);
        if (injected) return { ok: false, ...injected };
        if (options.successForContact?.(part.contactId)) {
          part.onTransition("sent_verified");
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
        if (options.multipart && kind === "text") {
          part.onTransition("sent_verified");
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
        if (options.transitions) for (const transition of options.transitions) part.onTransition(transition);
        if (options.pause) active = false;
        return { ok: false, send_attempted: Object.hasOwn(options, "sendAttempted") ? options.sendAttempted : false,
          blocked_reason: options.reasonForContact?.(part.contactId) || reasonCode,
          ...(options.sendResult ? { send_result: options.sendResult } : {}),
          ...(options.preClick ? { pre_send_retry_exhausted: true } : {}) };
      } };
    const workflow = createTouchWorkflow(localConfig);
    const ids = options.contactIds || [contact.id];
    const payload = workflow.prepareWorkflowTask({ script: "故障注入", contactIds: ids, ...(options.multipart ? { imageIds: [imageId] } : {}) });
    const record = { id: crypto.randomUUID(), payload, progress: { done: 0 }, status: "running" };
    return { workflow, record, payload, attempts, failures, bills, context: localContext, setActive: (value) => { active = value; },
      restart: () => createTouchWorkflow(localConfig), setContacts: (contacts) => { liveContacts = contacts; },
      step: () => workflow.runWorkflowStep(record, localContext), state: () => taskState(record) };
  };
  {
    const ids = [contact.id, secondContact.id, thirdContact.id, fourthContact.id];
    const advance = () => clock.setTime(clock.getTime() + 60_000);
    for (const cause of ["wechat_window_ambiguous", "wechat_window_not_found"]) {
      let restored = false;
      const test = await testFailure(cause, { contactIds: ids, successForContact: id => restored || id === contact.id });
      await test.step();
      advance();
      if (cause === "wechat_window_not_found") {
        assert.equal((await test.step()).waitingReason, "wechat_environment_recovery");
        advance();
      }
      const pause = await test.step();
      assert.equal(pause.reasonCode, "touch_wechat_window_paused");
      assert.equal(test.state().current_index, 1);
      assert.equal(test.state().results[1].status, "generated");
      assert.deepEqual([...new Set(test.attempts.map(a => a.contactId))], ids.slice(0, 2));
      const resumed = test.restart();
      restored = true;
      assert.equal(resumed.canRetryWorkflowTask(test.record, test.payload), true);
      const before = test.attempts.length;
      for (let i = 1; i < ids.length; i++) { advance(); await resumed.runWorkflowStep(test.record, test.context); }
      assert.deepEqual(test.attempts.slice(before).map(a => a.contactId), ids.slice(1));
      assert.equal(test.state().status, "completed");
    }
    let ready = false;
    const images = await testFailure("image_paste_not_accepted", { contactIds: ids, multipart: true, preClick: true,
      reasonForContact: id => id === secondContact.id ? "image_send_pre_click_timeout" : "image_paste_not_accepted",
      successForContact: () => ready });
    await images.step(); advance(); await images.step(); advance();
    const paused = await images.step();
    assert.equal(paused.status, "needs_attention");
    assert.equal(paused.result.deliveryStatus, "partial_sent");
    assert.equal(images.state().current_index, 2);
    assert.deepEqual(images.state().results[2].message_parts.map(p => p.status), ["sent_verified", "not_attempted"]);
    assert.equal(images.attempts.length, 6);
    ready = true;
    const resumed = images.restart();
    assert.equal(resumed.canRetryWorkflowTask(images.record, images.payload), true);
    async function finishImages() {
      for (let i = 0; i < ids.length + 1; i++) {
        advance();
        if ((await resumed.runWorkflowStep(images.record, images.context)).status === "completed") return;
      }
      assert.fail("image recovery did not finish");
    }
    await finishImages();
    assert.equal(resumed.retrySkippedWorkflowTask(images.record, ids.slice(0, 2)).ok, true);
    await finishImages();
    assert.deepEqual(images.attempts.filter(a => a.kind === "text").map(a => a.contactId), ids);
    assert.deepEqual(images.attempts.slice(6).filter(a => a.kind === "image").map(a => a.contactId),
      [thirdContact.id, fourthContact.id, contact.id, secondContact.id]);
    assert.ok(images.state().results.every(r => r.status === "sent_verified"));
  }
  const recoverableCodes = ["message_snapshot_unavailable", "atomic_send_not_verified", "atomic_draft_changed",
    "message_input_failed", "message_input_failed_clipboard_write_or_paste_failed_attempts_2",
    "message_input_failed_wechat_clipboard_read_failed", "wechat_focus_failed", "wechat_clipboard_read_failed",
    "wechat_window_identity_mismatch", "new_pre_send_test_reason", "image_driver_failed", "image_existing_draft_clear_failed"];
  for (const reasonCode of recoverableCodes) {
    const test = await testFailure(reasonCode, { multipart: reasonCode.startsWith("image_"),
      transitions: ["atomic_send_not_verified", "atomic_draft_changed"].includes(reasonCode) ? ["prepared", "sending"] : [] });
    const first = await test.step();
    assert.equal(first.status, "pending", reasonCode);
    assert.equal(first.waitingReason, "wechat_pre_send_recovery", reasonCode);
    assert.equal(first.retryAfterMs, 3000, reasonCode); // one retry, then skip
    let third = await test.step();
    // Nothing of a text-only contact went out: it gets the end-of-list round (2026-11-17); a
    // contact whose text already went out (image codes) is a partial send and is never retried.
    assert.equal(third.result?.autoRetryQueued === 1, !reasonCode.startsWith("image_"), `${reasonCode}: end-of-list round`);
    const attemptsBeforeRound = test.attempts.length;
    for (let step = 0; step < 6 && third.status !== "completed"; step++) { clock.setTime(clock.getTime() + 10_000); third = await test.step(); }
    if (!reasonCode.startsWith("image_")) assert.ok(test.attempts.length > attemptsBeforeRound, `${reasonCode}: the round tried the contact again`);
    assert.equal(third.status, "completed", reasonCode);
    assert.equal(third.progress.done, 1, reasonCode);
    assert.equal(test.state().results[0].status, "pre_send_skipped", reasonCode);
    assert.equal(test.failures.length, 1, `${reasonCode}: only the final skip gets a passport failure`);
    assert.equal(test.bills.at(-1)?.[0]?.ruleId, "", `${reasonCode}: pre-send skips have no search rule id in the run bill`);
  }
  const foreground = await testFailure("message_input_failed_wechat_window_not_foreground_attempts_3");
  result = await foreground.step();
  assert.equal(result.waitingReason, "wechat_environment_recovery");
  assert.equal(result.retryAfterMs, 30000);

  const cancelled = await testFailure("batch_cancelled", { pause: true });
  result = await cancelled.step();
  assert.equal(result.status, "pending");
  assert.equal(cancelled.state().results[0].pre_send_recovery_attempts || 0, 0);
  assert.equal(cancelled.state().results[0].environment_recovery_started_at, undefined);
  assert.equal(cancelled.state().pre_send_skip_streak, undefined);
  for (const sendAttempted of [null, true]) {
    const uncertain = await testFailure("atomic_send_not_verified", { sendAttempted,
      ...(sendAttempted === null ? { sendResult: "not_attempted" } : {}) });
    result = await uncertain.step();
    // Unattended: an unconfirmable send counts as sent and the task moves on (one contact: done).
    assert.equal(result.status, "completed");
    assert.equal(result.result.reasonCode, "outcome_unknown");
    assert.equal(result.result.assumedSent, true);
    const before = uncertain.attempts.length;
    await createTouchWorkflow({ ...config, readContacts: () => [contact, secondContact, thirdContact, fourthContact],
      execute: () => { throw new Error("unknown outcome must not retry"); } }).runWorkflowStep(uncertain.record, uncertain.context);
    assert.equal(uncertain.attempts.length, before);
  }
  const preparedOnly = await testFailure("atomic_send_not_verified", { transitions: ["prepared"] });
  result = await preparedOnly.step();
  assert.equal(result.result.reasonCode, "outcome_unknown");
  assert.equal(preparedOnly.state().results[0].status, "outcome_unknown_skipped");
  const preparedCallCount = preparedOnly.attempts.length;
  let restartedPreparedCalls = 0;
  await createTouchWorkflow({ ...config, readContacts: () => [contact, secondContact, thirdContact, fourthContact],
    execute: () => { restartedPreparedCalls += 1; throw new Error("prepared-only unknown must not execute after restart"); }
  }).runWorkflowStep(preparedOnly.record, preparedOnly.context);
  assert.equal(preparedOnly.attempts.length, preparedCallCount, "7b: a new workflow instance cannot retry prepared-only unknown");
  assert.equal(restartedPreparedCalls, 0);
  for (const [reasonCode, transitions] of [["atomic_send_not_verified", ["prepared"]],
    ["wechat_search_network_lookup_misclick", []]]) {
    const diagnosticLevels = [];
    const test = await testFailure(reasonCode, { transitions });
    const stop = require("./diagnostics.cjs").diagnostics().subscribe((entry) => {
      if (entry.event === "workflow_contact_send.failed") diagnosticLevels.push(entry.level);
    });
    await test.step();
    stop();
    assert.deepEqual(diagnosticLevels, ["error"], `${reasonCode} takes an attention/unknown branch, not bounded recovery`);
  }
  {
    // Field 2026-12-23: a run stopped on one contact whose chat could not be confirmed and met that contact again after every
    // resume. Nothing was sent: one retry, then the next contact.
    const stuck = await testFailure("wechat_search_result_landing_unverified", { contactIds: [contact.id, secondContact.id, thirdContact.id],
      successForContact: id => id !== secondContact.id });
    for (let step = 0; step < 4; step += 1) {
      assert.notEqual((await stuck.step()).status, "needs_attention");
      clock.setTime(clock.getTime() + 60_000);
    }
    assert.deepEqual(stuck.attempts.map(item => item.contactId), [contact.id, secondContact.id, secondContact.id, thirdContact.id]);
    assert.equal(stuck.state().results[2].status, "sent_verified");
  }
  const pausedReason = await testFailure("workflow_paused");
  result = await pausedReason.step();
  assert.equal(result.status, "pending");
  assert.equal(pausedReason.state().results[0].environment_recovery_started_at, undefined);
  const disabledDuringSend = await testFailure("message_snapshot_unavailable", { pause: true });
  result = await disabledDuringSend.step();
  assert.equal(result.status, "pending");
  assert.equal(disabledDuringSend.state().results[0].pre_send_recovery_attempts || 0, 0);

  const excludedCodes = ["batch_authorization_missing", "task_context_missing", "task_context_mismatch", "executor_contact_mismatch",
    "contact_snapshot_changed", "touch_sequence_changed", "contact_or_message_missing", "wechat_account_identity_missing",
    "wechat_account_not_verified", "wechat_account_changed", "wechat_account_directory_missing", "wechat_account_ambiguous",
    "real_send_already_attempted", "real_send_not_armed", "real_send_explicit_allow_missing",
    "real_send_final_confirmation_missing", "real_send_gate_failed", "real_send_session_not_verified",
    "send_gate_not_passed", "prepared_task_persist_failed",
    "wechat_id_name_conflict", "contact_identity_ambiguous", "touch_image_changed", "image_attempt_context_missing",
    "task_attention_reason_missing", "invalid_unclassified_reason"];
  for (const reasonCode of excludedCodes) {
    const test = await testFailure(reasonCode);
    result = await test.step();
    assert.equal(result.status, "needs_attention", reasonCode);
    assert.equal(test.state().results[0].pre_send_recovery_attempts || 0, 0, reasonCode);
    assert.notEqual(test.state().results[0].status, "pre_send_skipped", reasonCode);
  }
  for (const multipart of [false, true]) {
    const test = await testFailure("image_driver_failed", { multipart, contactIds: [contact.id, secondContact.id, thirdContact.id] });
    for (let person = 0; person < 2; person += 1) {
      for (let attempt = 0; attempt < 1; attempt += 1) assert.equal((await test.step()).waitingReason, "wechat_pre_send_recovery");
      result = await test.step();
      assert.equal(result.progress.done, person + 1);
      assert.equal(test.state().results[person].status, "pre_send_skipped");
    }
    for (let attempt = 0; attempt < 1; attempt += 1) assert.equal((await test.step()).waitingReason, "wechat_pre_send_recovery");
    result = await test.step();
    // A third same-cause failure is skipped like the others; the run is not stopped. Contacts of
    // which nothing went out are queued for the end-of-list round (2026-11-17); partial sends never.
    if (multipart) assert.equal(result.status, "completed");
    else assert.equal(result.result?.autoRetryQueued, 3);
    assert.equal(result.result.deliveryStatus, multipart ? "partial_sent" : "not_attempted",
      "the skip delivery status must include already verified message parts");
    assert.equal(test.state().results[2].status, multipart ? "pre_send_skipped" : "generated");
    if (!multipart) assert.equal(test.state().results[2].auto_retried, true, "queued for the end-of-list round");
    if (multipart) assert.deepEqual(test.state().results[2].message_parts.map((part) => part.status),
      ["sent_verified", "not_attempted"], "the skip keeps the verified text and the unsent image");
    assert.equal(test.failures.length, 3, "three final skips consume one passport failure each");
  }
  {
    // The first three contacts of a run fail the same way before anything went out: the run
    // pauses with one plain sentence; the fourth contact is never tried (user 2026-11-09).
    const early = await testFailure("message_snapshot_unavailable", { contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id] });
    for (let person = 0; person < 2; person += 1) {
      assert.equal((await early.step()).waitingReason, "wechat_pre_send_recovery");
      assert.equal((await early.step()).status, "pending", "the first two are skipped as before");
    }
    assert.equal((await early.step()).waitingReason, "wechat_pre_send_recovery");
    result = await early.step();
    assert.equal(result.status, "needs_attention", "the third same-cause failure at the start pauses the run");
    assert.equal(result.reasonCode, "touch_early_failure_paused");
    assert.equal(result.error, "这台电脑暂时发不出去，问题已经自动上报，不需要您做别的。软件更新修好后，点「继续」接着发剩下的人。");
    assert.equal(early.state().status, "paused");
    assert.equal(early.state().pre_send_skip_streak, undefined, "a continued run needs three new same-cause failures to pause again");
    assert.equal(early.state().current_index, 3);
    assert.equal(early.state().results[2].status, "pre_send_skipped");
    assert.equal(early.attempts.filter((item) => item.contactId === fourthContact.id).length, 0, "the fourth contact is not tried");
    assert.equal(early.workflow.canRetryWorkflowTask(early.record, early.payload), true, "the paused run can be continued later");

    // Once a contact went out, the same three failures afterwards keep skipping as before.
    const afterSend = await testFailure("message_snapshot_unavailable", { contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id],
      successForContact: (id) => id === contact.id });
    assert.equal((await afterSend.step()).status, "pending");
    assert.equal(afterSend.state().results[0].status, "sent_verified");
    for (let steps = 0; steps < 20 && result.status !== "completed"; steps += 1) {
      clock.setTime(clock.getTime() + 10 * 60_000); // past the safety interval between contacts
      result = await afterSend.step();
      assert.notEqual(result.status, "needs_attention", "scattered failures after a send never pause the run");
    }
    assert.equal(result.status, "completed");
    assert.deepEqual(afterSend.state().results.map((row) => row.status), ["sent_verified", "pre_send_skipped", "pre_send_skipped", "pre_send_skipped"]);
    assert.equal(afterSend.state().results[3].status, "pre_send_skipped");
  }
  const different = await testFailure("message_snapshot_unavailable", {
    contactIds: [contact.id, secondContact.id, thirdContact.id],
    reasonForContact: (id) => id === secondContact.id ? "image_driver_failed" : "message_snapshot_unavailable"
  });
  for (let person = 0; person < 3; person += 1) {
    await different.step(); result = await different.step();
    assert.notEqual(result.status, "needs_attention", "X, Y, X must not trip a same-reason circuit");
  }
  const snapshotReset = await testFailure("message_snapshot_unavailable", {
    contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id]
  });
  for (let person = 0; person < 2; person += 1) {
    await snapshotReset.step(); await snapshotReset.step();
  }
  snapshotReset.setContacts([contact, secondContact, fourthContact]);
  assert.equal((await snapshotReset.step()).progress.done, 3);
  assert.equal(snapshotReset.state().pre_send_skip_streak, undefined, "snapshot change clears the prior pre-send streak");
  await snapshotReset.step();
  assert.notEqual((await snapshotReset.step()).status, "needs_attention");

  const manualReset = await testFailure("message_snapshot_unavailable", {
    contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id],
    resultForContact: (id) => id === thirdContact.id
      ? { send_attempted: null, blocked_reason: "atomic_send_not_verified" } : null
  });
  for (let person = 0; person < 2; person += 1) {
    await manualReset.step(); await manualReset.step();
  }
  assert.equal((await manualReset.step()).result.reasonCode, "outcome_unknown");
  assert.equal(manualReset.state().pre_send_skip_streak, undefined, "an attempted (assumed sent) contact clears the prior pre-send streak");
  await manualReset.step();
  assert.notEqual((await manualReset.step()).status, "needs_attention");

  const identityReset = await testFailure("message_snapshot_unavailable", {
    contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id],
    reasonForContact: (id) => id === thirdContact.id ? "exact_search_result_not_found" : "message_snapshot_unavailable"
  });
  for (let person = 0; person < 2; person += 1) {
    await identityReset.step(); await identityReset.step();
  }
  assert.equal((await identityReset.step()).progress.done, 3);
  assert.equal(identityReset.state().pre_send_skip_streak, undefined, "identity skip clears pre-send count");
  await identityReset.step();
  assert.notEqual((await identityReset.step()).status, "needs_attention");

  const preSendResetsIdentity = await testFailure("message_snapshot_unavailable", {
    contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id],
    resultForContact: (id) => id === thirdContact.id ? null : {
      send_attempted: false, blocked_reason: "search_result_identity_unverified",
      diagnostics: { rule_id: "search-r008", candidate_set_hash: "unchanged" }
    }
  });
  for (let person = 0; person < 2; person += 1) {
    assert.equal((await preSendResetsIdentity.step()).waitingReason, "wechat_identity_recovery");
    assert.equal((await preSendResetsIdentity.step()).progress.done, person + 1);
  }
  assert.equal(preSendResetsIdentity.state().identity_skip_streak.count, 2);
  await preSendResetsIdentity.step(); await preSendResetsIdentity.step();
  assert.equal(preSendResetsIdentity.state().identity_skip_streak, undefined, "pre-send skip clears identity count");
  assert.equal((await preSendResetsIdentity.step()).waitingReason, "wechat_identity_recovery");
  assert.notEqual((await preSendResetsIdentity.step()).status, "needs_attention");
  const succeededBetween = await testFailure("message_snapshot_unavailable", {
    contactIds: [contact.id, secondContact.id, thirdContact.id, fourthContact.id],
    successForContact: (id) => id === secondContact.id
  });
  await succeededBetween.step(); await succeededBetween.step();
  result = await succeededBetween.step();
  assert.equal(result.result.deliveryStatus, "sent_verified");
  clock.setTime(clock.getTime() + result.retryAfterMs);
  for (let person = 0; person < 2; person += 1) {
    await succeededBetween.step(); result = await succeededBetween.step();
    assert.notEqual(result.status, "needs_attention", "a verified contact resets the prior failure streak");
  }
  const rejoined = await testFailure("message_snapshot_unavailable", { contactIds: [contact.id, secondContact.id] });
  // Both are skipped, retried once at the end of the list (2026-11-17), skipped again: the run ends.
  for (let step = 0; step < 12 && (await rejoined.step()).status !== "completed"; step += 1) clock.setTime(clock.getTime() + 10_000);
  assert.equal(rejoined.state().status, "completed");
  assert.equal(rejoined.state().auto_retry_round_done, true);
  assert.ok(rejoined.state().results.every((row) => row.status === "pre_send_skipped"));
  assert.equal(rejoined.workflow.retrySkippedWorkflowTask(rejoined.record, [contact.id, secondContact.id]).ok, true);
  assert.equal(rejoined.state().pre_send_skip_streak, undefined);
  for (let person = 0; person < 2; person += 1) {
    await rejoined.step(); await rejoined.step(); result = await rejoined.step();
    assert.notEqual(result.status, "needs_attention", "rejoining the skipped set starts a new streak");
  }
  // A logged-out WeChat waits for login instead (2026-11-15); another environment cause still skips.
  for (const reasonCode of ["wechat_window_not_foreground", "image_send_pre_click_timeout"]) {
    const test = await testFailure(reasonCode, { contactIds: [contact.id, secondContact.id, thirdContact.id],
      preClick: reasonCode === "image_send_pre_click_timeout" });
    for (let person = 0; person < 3; person += 1) {
      result = await test.step();
      if (reasonCode === "wechat_window_not_foreground") {
        assert.equal(result.waitingReason, "wechat_environment_recovery");
        clock.setTime(clock.getTime() + 10 * 60_000);
        result = await test.step();
      }
      assert.equal(result.status, "pending", "the run never stops on a same-cause streak");
    }
    // Nothing of them went out: all three are queued for the end-of-list round (2026-11-17).
    assert.equal(result.result?.autoRetryQueued, 3, reasonCode);
    assert.equal(test.state().results[2].skip_record.reasonCode, reasonCode);
  }

  atomicMismatch = true;
  const atomicWorkflow = createTouchWorkflow(config);
  const atomicPayload = atomicWorkflow.prepareWorkflowTask({ script: "会话变化暂停测试", contactIds: [contact.id] });
  const atomicRecord = { id: crypto.randomUUID(), payload: atomicPayload, progress: { done: 0 }, status: "running" };
  result = await atomicWorkflow.runWorkflowStep(atomicRecord, context);
  assert.equal(result.status, "pending", "会话身份变化不能被误判为联系人不存在");
  assert.equal(result.waitingReason, "wechat_pre_send_recovery");
  assert.equal(result.result.deliveryStatus, "not_attempted");
  atomicMismatch = false;

  assert.throws(() => normalizeTouchLink("javascript:alert(1)"));
  assert.equal(normalizeTouchLink("https://example.com/product"), "https://example.com/product");

  const imageBytes = Buffer.from("isolated image transport fixture");
  const imagePath = path.join(root, "image-fixture.png");
  fs.writeFileSync(imagePath, imageBytes);
  let clicks = 0;
  const imageOptions = { baseDir: path.join(root, "receipt"), attemptId: "one-image", context: {},
    image: { path: imagePath, sha256: crypto.createHash("sha256").update(imageBytes).digest("hex") },
    runner: async () => { clicks++; return { ok: true, sendAttempted: true, draftVerified: true, conversationVerified: true }; } };
  assert.equal((await sendWechatImage(imageOptions)).ok, true);
  assert.equal((await sendWechatImage(imageOptions)).ok, true);
  assert.equal(clicks, 1, "An image receipt prevents a second native send");
  for (const claimed of [false, true]) {
    const stop = new AbortController();
    let attempts = 0;
    const input = { ...imageOptions, baseDir: path.join(root, "pause-image-" + claimed), runner: async (_script, env) => {
      attempts++;
      const file = env.XIAOXI_CLICK_PERMIT;
      if (claimed || attempts > 1) fs.renameSync(file, file + ".claimed");
      if (attempts === 1) stop.abort();
      return fs.existsSync(file + ".claimed")
        ? { ok: true, sendAttempted: true, draftVerified: true, conversationVerified: true }
        : { ok: false, reason: "workflow_paused", sendAttempted: false };
    } };
    const paused = await sendWechatImage({ ...input, signal: stop.signal });
    assert.equal(paused.send_attempted, claimed);
    assert.equal((await sendWechatImage(input)).ok, true);
    assert.equal(attempts, claimed ? 1 : 2, "only a pre-click pause can re-enter the image driver");
    assert.deepEqual(fs.readdirSync(input.baseDir), ["image-send.json"]);
  }
  const uncertainImage = { ...imageOptions, baseDir: path.join(root, "uncertain-receipt"), runner: async (_script, _env, options) => {
    clicks++;
    assert.equal(options.diagnostics, true, "image send must request fixed-token timeout diagnostics");
    return { ok: false, reason: "powershell_timeout", diagnostics: { image_stage: "post_send_confirmation", image_clipboard_operation: "image_write" } };
  } };
  const uncertainResult = await sendWechatImage(uncertainImage);
  assert.equal(uncertainResult.send_attempted, null);
  assert.equal(uncertainResult.driver_stage, "post_send_confirmation", "a killed image sender must expose its last entered stage");
  assert.equal(uncertainResult.clipboard_operation, "image_write");
  const afterTimeout = clicks;
  await sendWechatImage(uncertainImage);
  assert.equal(clicks, afterTimeout, "A terminated native sender remains quarantined by its durable receipt");
  let preClickTimeoutAttempts = 0;
  const retryProgress = [];
  const preClickTimeout = { ...imageOptions, baseDir: path.join(root, "pre-click-timeout"), onDiagnostic: (entry) => retryProgress.push(entry),
    wait: async () => { assert.equal(retryProgress.at(-1).stage, "image_retry_wait"); }, runner: async (_script, env) => {
    preClickTimeoutAttempts += 1;
    const stage = preClickTimeoutAttempts === 1 ? "existing_draft_clear" : "paste";
    return { ok: false, reason: "powershell_timeout", diagnostics: { image_progress: [{ stage, status: "start", retry_index: Number(env.XIAOXI_IMAGE_RETRY_INDEX) }] } };
  } };
  const preClickResult = await sendWechatImage(preClickTimeout);
  assert.equal(preClickTimeoutAttempts, 2, "a trusted pre-click timeout must run one complete retry");
  assert.equal(preClickResult.send_attempted, false);
  assert.equal(preClickResult.blocked_reason, "image_send_pre_click_timeout");
  assert.equal(preClickResult.pre_send_retry_exhausted, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(preClickTimeout.baseDir, "image-send.json"), "utf8")).status, "not_attempted",
    "trusted pre-click exhaustion must finalize its durable receipt");
  let imageClock = 0;
  let budgetCalls = 0;
  const budgetTimeout = { ...imageOptions, baseDir: path.join(root, "image-budget-exhausted"), now: () => imageClock,
    wait: async () => { throw new Error("exhausted budget must not start a retry delay"); }, runner: async () => {
      budgetCalls++;
      imageClock += 180_000;
      return { ok: false, reason: "powershell_timeout", diagnostics: { image_progress: [{ stage: "paste", status: "start", retry_index: 0 }] } };
    } };
  const budgetResult = await sendWechatImage(budgetTimeout);
  assert.equal(budgetCalls, 1, "real budget exhaustion must not manufacture a second attempt");
  assert.equal(budgetResult.send_attempted, false);
  assert.equal(budgetResult.diagnostics.retry_count, 0);
  assert.equal(budgetResult.diagnostics.image_progress_lost, false, "budget exhaustion must retain reliable pre-click proof");
  assert.equal(JSON.parse(fs.readFileSync(path.join(budgetTimeout.baseDir, "image-send.json"), "utf8")).status, "not_attempted");
  let allowImageRetry = true;
  const pausedRetry = { ...preClickTimeout, baseDir: path.join(root, "paused-image-retry"),
    isExecutionAllowed: () => allowImageRetry, wait: async () => { allowImageRetry = false; } };
  assert.equal((await sendWechatImage(pausedRetry)).blocked_reason, "workflow_paused");
  assert.equal(JSON.parse(fs.readFileSync(path.join(pausedRetry.baseDir, "image-send.json"), "utf8")).status, "not_attempted");
  const beforeRetry = preClickTimeoutAttempts;
  const hungRetry = { ...preClickTimeout, baseDir: path.join(root, "hung-image-retry"),
    checkWechatResponse: async () => "wechat_window_unresponsive" };
  assert.equal((await sendWechatImage(hungRetry)).blocked_reason, "wechat_window_unresponsive");
  assert.equal(preClickTimeoutAttempts, beforeRetry + 1, "a hang during retry delay must block the second paste");
  assert.equal(JSON.parse(fs.readFileSync(path.join(hungRetry.baseDir, "image-send.json"), "utf8")).status, "not_attempted");
  const imageProgress = [];
  const pasteIgnored = { ...imageOptions, baseDir: path.join(root, "image-paste-ignored"),
    context: { inputPoint: { xRatio: 0.65, yRatio: 0.88 } },
    onDiagnostic: (entry) => { imageProgress.push(entry); throw new Error("display listener fault"); },
    runner: async (_script, env, options) => {
      assert.equal(env.XIAOXI_INPUT_Y_RATIO, "0.88");
      options.onImageProgress({ stage: "paste", status: "start", paste_method: "file_drop", send_button_color: "227,227,227",
        input_point_source: "verified", message: "private clipboard contents" });
      return { ok: false, reason: "image_paste_not_accepted", sendAttempted: false };
    } };
  const pasteResult = await sendWechatImage(pasteIgnored);
  assert.equal(pasteResult.pre_send_retry_exhausted, true, "a paste WeChat ignored twice must not restart the whole contact search");
  assert.equal(pasteResult.blocked_reason, "image_paste_not_accepted");
  assert.equal(pasteResult.send_attempted, false);
  assert.equal(imageProgress[0].phase, "start");
  assert.equal(imageProgress[0].paste_method, "file_drop");
  assert.doesNotMatch(JSON.stringify(imageProgress), /private clipboard contents/u);
  let postClickAttempts = 0;
  const postClickTimeout = { ...imageOptions, baseDir: path.join(root, "post-click-timeout"), wait: async () => {}, runner: async () => {
    postClickAttempts += 1;
    return { ok: false, reason: "powershell_timeout", diagnostics: { image_progress: [{ stage: "click_send", status: "start", retry_index: 0 }, { stage: "paste", status: "start", retry_index: 0 }] } };
  } };
  const postClickResult = await sendWechatImage(postClickTimeout);
  assert.equal(postClickResult.send_attempted, null, "a click-stage timeout must remain outcome_unknown");
  assert.equal(postClickAttempts, 1, "once the click stage was reached, a later pre-click-looking stage must not make the timeout retryable");
  const trimmedClickResult = await sendWechatImage({ ...postClickTimeout, baseDir: path.join(root, "trimmed-click-timeout"),
    runner: async () => ({ ok: false, reason: "powershell_timeout", diagnostics: { image_send_attempted: true,
      image_progress: [{ stage: "paste", status: "start", retry_index: 0 }] } }) });
  assert.equal(trimmedClickResult.send_attempted, null, "a retained click latch must outweigh a truncated pre-click-looking history");
  const claimedTimeout = { ...postClickTimeout, baseDir: path.join(root, "claimed-timeout"),
    runner: async (_script, env) => {
      fs.renameSync(env.XIAOXI_CLICK_PERMIT, env.XIAOXI_CLICK_PERMIT + ".claimed");
      return { ok: false, reason: "powershell_timeout", sendAttempted: false,
        diagnostics: { image_progress: [{ stage: "paste", retry_index: 0 }] } };
    } };
  assert.equal((await sendWechatImage(claimedTimeout)).send_attempted, null, "a claimed click overrides delayed pre-click diagnostics");
  assert.equal((await sendWechatImage(claimedTimeout)).blocked_reason, "image_previous_outcome_unknown");
  const diagnosedImage = { ...imageOptions, baseDir: path.join(root, "diagnosed-image"), runner: async () => ({
    ok: false, reason: "image_driver_failed", sendAttempted: false, ruleId: "image-r007",
    driverStage: "clipboard_image_write", errorLine: 167, errorId: "SetImage", errorType: "System.Runtime.InteropServices.ExternalException",
    errorHResult: "hresult_800401D0"
  }) };
  const diagnosedResult = await sendWechatImage(diagnosedImage);
  assert.deepEqual({
    rule_id: diagnosedResult.rule_id, driver_stage: diagnosedResult.driver_stage, error_line: diagnosedResult.error_line,
    driver_error_id: diagnosedResult.driver_error_id, driver_exception_type: diagnosedResult.driver_exception_type,
    driver_exception_hresult: diagnosedResult.driver_exception_hresult, send_attempted: diagnosedResult.send_attempted
  }, {
    rule_id: "image-r007", driver_stage: "clipboard_image_write", error_line: 167, driver_error_id: "SetImage",
    driver_exception_type: "System.Runtime.InteropServices.ExternalException", driver_exception_hresult: "hresult_800401D0",
    send_attempted: false
  });

  const worker = require("node:child_process").spawnSync(process.execPath, ["-e", `
    const cp = require("node:child_process");
    let powerShellLaunches = 0;
    for (const method of ["spawn", "spawnSync"]) {
      const original = cp[method];
      cp[method] = (...args) => {
        if (/^(?:powershell|pwsh)(?:\\.exe)?$/iu.test(require("node:path").basename(String(args[0])))) {
          powerShellLaunches += 1;
          throw new Error("T8 must not launch PowerShell");
        }
        return original(...args);
      };
    }
    require(${JSON.stringify(__filename)}).checkMultipartReuse().then(() => {
      if (powerShellLaunches !== 0) throw new Error("PowerShell was launched");
      process.stdout.write("T8 multipart session reuse checks passed; PowerShell launches: 0\\n");
    }).catch((error) => { process.stderr.write(error.stack + "\\n"); process.exitCode = 1; });
  `], { encoding: "utf8", timeout: 120_000 });
  assert.equal(worker.status, 0, worker.stderr || worker.error?.message || "T8 isolated worker failed");
  process.stdout.write(worker.stdout);
}

async function checkMultipartReuse() {
  const { executeVerifiedContactSend } = require("../../rpa/active_touch/state_machine.dev.cjs");
  const { loadState, saveState } = require("../../rpa/active_touch/state_machine.cjs");
  const { loadTaskState } = require("../../rpa/active_touch/touch_task_state.cjs");
  const TOKEN = "conversation:v2:81:91:visual:fixture-token";
  const preparedWindow = (hWnd = 91) => ({ ok: true, inspectionOnly: true, normalized: true,
    layoutMode: "stable_target", focused: true, pid: 81, hWnd, processName: "Weixin" });

  async function scenario(settings = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-t8-reuse-"));
    const contact = { id: "t8-contact", name: "测试客户", wechatId: "wxid_t8", wechatAccountId: "test_account", allowed: true };
    const contacts = settings.duplicateName ? [contact, { ...contact, id: "other", wechatId: "wxid_other" }] : [contact];
    fs.writeFileSync(path.join(root, "contacts.json"), JSON.stringify(contacts));
    if (settings.flag !== undefined) fs.writeFileSync(path.join(root, "feature-flags.json"), settings.flag);
    const logger = require("./diagnostics.cjs").configureDiagnostics({ rootDir: path.join(root, "diagnostics") });
    const events = [], passports = [];
    const unsubscribe = logger.subscribe((entry) => events.push(entry));
    const counts = { select: 0, preflight: 0, click: 0, inspector: 0, text: 0, image: 0 };
    const inspections = [];
    let clock = Date.parse("2026-09-27T08:00:00.000Z");
    let enabled = true;
    let firstText = false;
    const imageId = "b".repeat(64);
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "t8" } }), release() {} },
      mediaStore: { validateIds: (ids) => ids, resolve: () => ({ path: "fixture-image.png" }) },
      passport: { bindTrace() {}, recordEvent: (...args) => passports.push(args), recordFailure: (...args) => passports.push(args),
        writeRunBill: (...args) => passports.push(args) },
      runStep: (args, context) => {
        const [command] = args;
        if (["select-customer", "calibrate", "send"].includes(command)) {
          if (command === "select-customer") counts.select += 1;
          return runCli(["node", "active_touch_cli.cjs", ...args, "--data-dir", context.dataDir]);
        }
        const state = loadState(context.dataDir);
        if (command === "click-search-result-dry-run") {
          counts.click += 1;
          if (settings.failFallback && path.basename(context.dataDir) === "1") {
            return { ok: false, blocked_reason: "search_result_identity_unverified", action: command };
          }
          const next = { ...state, conversation_located: true, conversation_verified: true,
            conversation_title: contact.name, located_window_title: contact.name,
            conversation_verification_mode: settings.titleMode ? "conversation_title" : "exact_wechat_id_search",
            conversation_token: TOKEN, conversation_title_mode: settings.titleMode ? "title" : "visual",
            search_input_done: true, search_result_clicked: true, search_query: contact.wechatId, search_query_type: "wechat_id",
            window_pid: 81, window_handle: "91", window_process_name: "Weixin",
            send_gate_status: "pending", real_send_status: "not_sent", blocked_reason: "" };
          saveState(context.dataDir, next);
          return { ok: true, state: next };
        }
        if (command === "input-message-dry-run") {
          const message = args[args.indexOf("--message") + 1];
          const next = { ...state, message_input_done: true, message_draft: message,
            message_input_point: { xRatio: 0.65, yRatio: 0.88 },
            send_gate_status: "pending", real_send_status: "not_sent", blocked_reason: "" };
          saveState(context.dataDir, next);
          return { ok: true, state: next };
        }
        throw new Error(`Unexpected CLI command: ${command}`);
      },
      execute: async (part) => {
        const index = Number(path.basename(part.baseDir));
        const alteredAnchor = index === 1 && part.reuseSession?.anchor
          ? { ...part.reuseSession.anchor,
            ...(settings.anchorContactChanged ? { contact_identity: "changed-contact" } : {}),
            ...(settings.anchorAccountChanged ? { wechat_account_id: "changed-account" } : {}) }
          : part.reuseSession?.anchor;
        const sent = await executeVerifiedContactSend({ ...part,
          ...(part.reuseSession ? { reuseSession: { ...part.reuseSession, anchor: alteredAnchor } } : {}),
          windowPreflight: async () => { counts.preflight += 1; return preparedWindow(); },
          sessionDriver: async () => {
            if (settings.sessionThrows && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation") {
              throw new Error("session fixture fault");
            }
            if (settings.pauseInGate && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation") enabled = false;
            return { ok: true,
              pid: settings.driverPidChanged && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation" ? 82 : 81,
              hWnd: settings.driverWindowChanged && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation" ? "92" : "91",
              processName: "Weixin", title: contact.name,
            accountId: "test_account", accountVerified: true,
            verificationMode: settings.modeChanged && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation"
              ? "conversation_title" : settings.titleMode ? "conversation_title" : "exact_wechat_id_search",
            conversationToken: settings.tokenMissing && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation"
              ? undefined : settings.tokenChanged && index === 1 && loadState(part.baseDir).session_source === "reused_verified_conversation"
                ? `${TOKEN}-changed` : TOKEN };
          },
          windowInspector: async (context) => {
            counts.inspector += 1; inspections.push(context);
            if (settings.inspectorThrows) throw new Error("inspection fixture fault");
            if (settings.inspectorActive) return { ok: false, reason: "wechat_user_active" };
            if (settings.inspectorRestarted) return { ok: false, reason: "wechat_window_identity_mismatch" };
            if (settings.inspectorUnfocused) return { ...preparedWindow(), focused: false };
            if (settings.inspectorLayoutChanged) return { ...preparedWindow(), layoutMode: "unknown" };
            return preparedWindow(settings.inspectorWindowChanged ? 92 : 91);
          },
          sendDriver: async () => { counts.text += 1; return { ok: true, sendAttempted: true,
            conversationVerified: true, composerVerified: true, draftVerified: true }; },
          bubbleVerifier: async (message, context) => context.phase === "before"
            ? { ok: true, snapshot: `before-${index}` }
            : { ok: true, exactMatch: true, outgoing: true, isLatest: true, isNew: true, messageText: message },
          imageSender: async ({ onTransition, context }) => {
            if (loadState(part.baseDir).session_source === "reused_verified_conversation") {
              assert.deepEqual(context.inputPoint, { xRatio: 0.65, yRatio: 0.88 }, "the image must reuse the preceding text's verified composer point");
            }
            counts.image += 1; onTransition?.("sent_verified");
            return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
          }
        });
        if (index === 0 && sent.ok && !firstText) {
          firstText = true;
          if (settings.expireAfterText) clock += 16_000;
          if (settings.rewindAfterText) clock -= 1_000;
          if (settings.pauseAfterText) enabled = false;
        }
        return settings.lateFailure && index === 0 && sent.ok ? { ...sent, ok: false } : sent;
      }
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，产品资料如下。", contactIds: [contact.id],
      ...(!settings.singleText ? { imageIds: settings.fourParts ? [imageId, imageId] : [imageId] } : {}),
      ...(settings.fourParts ? { link: "https://example.com/product" } : {}) });
    const record = { id: crypto.randomUUID(), payload, progress: { done: 0 }, status: "running" };
    let result = await workflow.runWorkflowStep(record, { isEnabled: () => enabled });
    if (settings.pauseAfterText) {
      assert.equal(result.status, "pending");
      enabled = true;
      result = await workflow.runWorkflowStep(record, { isEnabled: () => enabled });
    }
    const reuse = events.filter((entry) => entry.event === "send_stage" && entry.details?.stage === "session_reuse" && entry.details?.phase === "finish")
      .map((entry) => entry.details);
    const stages = (name) => events.filter((entry) => entry.event === "send_stage" && entry.details?.stage === name && entry.details?.phase === "finish");
    try {
      const taskDir = path.join(root, "workflow-tasks", crypto.createHash("sha256").update(record.id).digest("hex"));
      const task = loadTaskState(taskDir);
      assert.doesNotMatch(JSON.stringify({ result, task, passports, events }), /session_anchor/u,
        "session anchors must not escape the in-memory part boundary");
      if (fs.existsSync(logger.logFile)) assert.doesNotMatch(fs.readFileSync(logger.logFile, "utf8"), /session_anchor/u);
      for (const file of fs.readdirSync(taskDir, { recursive: true })) {
        const full = path.join(taskDir, file);
        if (fs.statSync(full).isFile() && /\.json(?:l)?$/u.test(file)) assert.doesNotMatch(fs.readFileSync(full, "utf8"), /session_anchor/u);
      }
      if (result.status === "completed") {
        const partsRoot = path.join(taskDir, "message-parts");
        assert.deepEqual(fs.existsSync(partsRoot) ? fs.readdirSync(partsRoot) : [], [], "completed multipart contact cleans up message-parts");
      }
      assert.equal(global.__t8PowerShellLaunches || 0, 0);
      return { result, counts, inspections, reuse, stages, task, events };
    } finally { unsubscribe(); fs.rmSync(root, { recursive: true, force: true }); }
  }

  const normal = await scenario({ fourParts: true });
  assert.equal(normal.result.status, "completed");
  assert.equal(normal.counts.select, 4);
  assert.equal(normal.counts.preflight, 1);
  assert.equal(normal.counts.click, 1);
  assert.equal(normal.stages("verify_session").length, 1);
  assert.equal(normal.stages("session_reuse_verify").length, 3);
  assert.equal(normal.counts.inspector, 3);
  assert.equal(normal.task.results[0].message_parts.every((part) => part.status === "sent_verified"), true);
  assert.deepEqual(normal.reuse.map((entry) => entry.reuse_outcome), ["reused", "reused", "reused"]);
  assert.deepEqual(normal.reuse.map((entry) => entry.reused_from_part), [0, 1, 2]);
  assert.equal(normal.inspections.every((entry) => entry.expectedPid === 81 && entry.expectedHWnd === "91" && entry.minIdleMs >= 1), true);
  const single = await scenario({ singleText: true });
  assert.equal(single.result.status, "completed");
  assert.equal(single.reuse.length, 0, "a single text send does not request a session anchor");

  const disabled = await scenario({ flag: '{"multipartSessionReuse":false}' });
  assert.equal(disabled.result.status, "completed");
  assert.equal(disabled.counts.preflight, 2);
  assert.equal(disabled.counts.click, 2);
  assert.deepEqual(disabled.reuse.map((entry) => entry.reuse_outcome), ["disabled"]);
  const malformed = await scenario({ flag: "{broken" });
  assert.equal(malformed.reuse[0].reuse_outcome, "reused");
  assert.equal(malformed.events.some((entry) => entry.event === "session_reuse.flags_invalid" && entry.level === "warn"), true);

  for (const [settings, expected] of [
    [{ tokenChanged: true }, "conversation_token_changed"],
    [{ tokenMissing: true }, "conversation_token_changed"],
    [{ modeChanged: true }, "session_verify_failed"],
    [{ tokenChanged: true, titleMode: true }, "session_verify_failed"],
    [{ inspectorActive: true }, "user_input_detected"],
    [{ inspectorWindowChanged: true }, "window_changed"],
    [{ inspectorUnfocused: true }, "window_not_ready"],
    [{ inspectorLayoutChanged: true }, "window_not_ready"],
    [{ inspectorRestarted: true }, "window_changed"],
    [{ inspectorThrows: true }, "window_not_ready"],
    [{ sessionThrows: true }, "window_not_ready"],
    [{ driverPidChanged: true }, "session_verify_failed"],
    [{ driverWindowChanged: true }, "session_verify_failed"],
    [{ anchorContactChanged: true }, "contact_changed"],
    [{ anchorAccountChanged: true }, "contact_changed"],
    [{ expireAfterText: true }, "anchor_expired"],
    [{ rewindAfterText: true }, "anchor_expired"],
    [{ duplicateName: true }, "name_not_unique"],
    [{ pauseAfterText: true }, "anchor_missing"]
  ]) {
    const failedReuse = await scenario(settings);
    assert.equal(failedReuse.result.status, "completed", `${expected}: full search still succeeds`);
    assert.equal(failedReuse.reuse.at(-1).reuse_outcome, expected);
    assert.equal(failedReuse.counts.preflight, 2);
    assert.equal(failedReuse.counts.click, 2);
    if (expected === "name_not_unique") assert.equal(failedReuse.counts.inspector, 0);
  }
  const failedSearch = await scenario({ tokenChanged: true, failFallback: true });
  assert.equal(failedSearch.reuse[0].reuse_outcome, "conversation_token_changed");
  assert.equal(failedSearch.result.reasonCode, "search_result_identity_unverified");
  assert.equal(failedSearch.counts.preflight, 2);
  assert.equal(failedSearch.counts.image, 0);
  const lateFailure = await scenario({ lateFailure: true });
  assert.equal(lateFailure.result.status, "completed");
  assert.equal(lateFailure.reuse[0].reuse_outcome, "anchor_missing", "a late failed return must clear the in-memory anchor");
  assert.equal(lateFailure.counts.text, 1);
  assert.equal(lateFailure.counts.image, 1);
  assert.equal(lateFailure.counts.click, 2);
  const pausedGate = await scenario({ pauseInGate: true });
  assert.equal(pausedGate.result.status, "pending");
  assert.equal(pausedGate.counts.text, 1);
  assert.equal(pausedGate.counts.image, 0, "a pause inside the reuse gate must not send the image");
}

// Field 2026-11-18/19: a task edited after contacts were skipped turned every one of them into
// "result unknown" without a search. Nothing of the old content went out, so the new one replaces it;
// a contact who already got part of the old content still stops.
async function checkEditedTaskSequence() {
  const { executeMessageSequence, messageParts } = require("./touch-message-sequence.cjs");
  const parts = messageParts("新文案", ["img2"]);
  const sent = [];
  const skipped = { message_parts: messageParts("旧文案", ["img1"]).map((part) => ({ kind: part.kind, signature: "old", status: "pending" })) };
  const ok = await executeMessageSequence({ row: skipped, parts, persist() {}, isEnabled: () => true,
    execute: async (part, index, mark) => { sent.push(part.kind); mark("prepared"); return { ok: true, state: { real_send_status: "sent_verified" } }; } });
  assert.equal(ok.ok, true); assert.deepEqual(sent, ["text", "image"]);
  const partly = { message_parts: [{ kind: "text", signature: "old", status: "sent_verified" }, { kind: "image", signature: "old2", status: "pending" }] };
  const stopped = await executeMessageSequence({ row: partly, parts, persist() {}, isEnabled: () => true, execute: async () => { throw new Error("must not send"); } });
  assert.equal(stopped.blocked_reason, "touch_sequence_changed");
}

module.exports = { checkTouchMessageSequence, checkMultipartReuse, checkEditedTaskSequence };
async function checkTouchFavoriteSequence() {
  const { normalizeTouchFavorite } = require("./touch-media.cjs");
  const {
    parseFavoriteItemName,
    matchFavoriteItem,
    extractRecipientFromHeader,
    recipientMatches
  } = require("../../rpa/active_touch/wechat_favorite_driver.cjs");

  assert.equal(normalizeTouchFavorite(null), null);
  assert.throws(() => normalizeTouchFavorite({ title: "" }));
  const norm = normalizeTouchFavorite({ category: "链接", title: "玺联惠 · AI短视频获客", rawName: "链接玺联惠 · AI短视频获客11月16日" });
  assert.equal(norm.category, "链接");
  assert.equal(norm.title, "玺联惠 · AI短视频获客");
  assert.ok(norm.query.length > 0);

  const parsedLink = parseFavoriteItemName("链接玺联惠 · AI短视频获客 — 6 位 AI 员工11月16日");
  assert.equal(parsedLink.category, "链接");
  const parsedVideo = parseFavoriteItemName("视频号为玺哥点赞！罗钧的号11月25日");
  assert.equal(parsedVideo.category, "视频号");

  assert.equal(extractRecipientFromHeader('发送收藏给"玺联惠 陈张胜"'), "玺联惠 陈张胜");
  assert.equal(recipientMatches("玺联惠 陈张胜", "玺联惠 陈张胜"), true);
  assert.equal(recipientMatches("玺联惠 陈张胜@玺联惠", "玺联惠 陈张胜"), true);
  assert.equal(recipientMatches("张三", "李四"), false);

  assert.equal(matchFavoriteItem([parsedLink, parsedVideo], parsedLink).status, "matched");
  assert.equal(matchFavoriteItem([parsedVideo], parsedLink).status, "not_found");
  assert.equal(matchFavoriteItem([parsedLink, parsedLink], parsedLink).status, "ambiguous");

  const favParts = messageParts("你好", [], "", norm);
  assert.deepEqual(favParts.map((p) => p.kind), ["text", "favorite"]);

  const row = {};
  const calls = [];
  const res = await executeMessageSequence({
    row, parts: favParts, persist() {}, isEnabled: () => true,
    execute: async (part, _idx, onTransition) => {
      calls.push(part.kind);
      onTransition("prepared");
      onTransition("sent_verified");
      return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
    }
  });
  assert.equal(res.ok, true);
  assert.deepEqual(calls, ["text", "favorite"]);
  assert.equal(row.message_parts.every((p) => p.status === "sent_verified"), true);

  const unknownRow = {};
  const uRes = await executeMessageSequence({
    row: unknownRow, parts: favParts, persist() {}, isEnabled: () => true,
    execute: async (part, _idx, onTransition) => {
      onTransition("prepared");
      if (part.kind === "favorite") {
        onTransition("outcome_unknown");
        return { ok: false, send_attempted: true, blocked_reason: "favorite_outcome_unknown" };
      }
      onTransition("sent_verified");
      return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
    }
  });
  assert.equal(uRes.ok, false);
  assert.equal(unknownRow.message_parts[0].status, "sent_verified");
  assert.equal(unknownRow.message_parts[1].status, "outcome_unknown");
}

if (require.main === module) checkTouchMessageSequence().then(checkEditedTaskSequence).then(checkTouchFavoriteSequence).then(() => process.stdout.write("Touch sequence checks passed: order, restart, partial failure, pause, unknown outcome, favorites and image receipts.\n")).catch(error => { console.error(error); process.exitCode = 1; });
