const assert = require("node:assert/strict");
process.exitCode = 1;
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWechatWorkflowController, workflowFailureReason } = require("./wechat-workflow.cjs");
const { createAiExpertStore } = require("./ai-expert.cjs");
const { EventEmitter } = require("node:events");
const { registerWechatWorkflowIpc } = require("./wechat-workflow-ipc.cjs");
const { createTouchWorkflow } = require("./touch-workflow.cjs");
const { createAutoReplyController } = require("./auto-reply-ipc.cjs");
const { loadTaskState, saveTaskState } = require("../../rpa/active_touch/touch_task_state.cjs");
const { createTaskPassportStore } = require("./task-passport.cjs");
const { configureDiagnostics } = require("./diagnostics.cjs");
const { classifyWechatFailureReason } = require("../shared/wechat-failure-policy.cjs");

const temporaryDirectories = [];
function trackedMkdtemp(prefix) {
  const dir = fs.mkdtempSync(prefix);
  temporaryDirectories.push(dir);
  return dir;
}

// A customer renamed in WeChat after being added: once contact sync writes the new remark,
// automatic reply must look for the new chat title, or the person is silently skipped.
async function checkRecipientsFollowContactSync() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-recipient-rename-"));
  const seen = [];
  const control = createWechatWorkflowController({
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "synced-account",
    reply: {
      prepareWorkflowRecipients: async () => [{ id: "wxid_customer", name: "A测试客户", remark: "A测试客户", wechatId: "wakeup", wechatAccountId: "synced-account" }],
      runWorkflowStep: async ({ recipients }) => { seen.push(recipients.map((person) => person.remark)); return { handled: false, status: "waiting" }; }
    },
    executors: {}
  });
  await control.addRecipients(["wxid_customer"]);
  await control.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await control.start();
  await control.tick();
  fs.mkdirSync(path.join(rootDir, "touch"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "touch", "contacts.json"), JSON.stringify([
    { id: "wxid_customer", name: "城胜", remark: "城胜", nickname: "若", wechatId: "wakeup", wechatAccountId: "synced-account" }]));
  await control.tick();
  assert.deepEqual(seen, [["A测试客户"], ["城胜"]], "after contact sync the reply looks for the renamed chat");
  await control.pause?.();
}

// Replies and Moments act on whichever WeChat account is logged in; after a
// switch away from the synced account the workflow must stop, not reply.
async function checkLiveAccountGate() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-live-account-"));
  let live = { ok: true };
  let replies = 0;
  const checked = [];
  const control = createWechatWorkflowController({
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "synced-account",
    verifyLiveAccount: async (accountId) => { checked.push(accountId); return live; },
    reply: {
      prepareWorkflowRecipients: async () => [{ id: "customer", name: "customer-name" }],
      runWorkflowStep: async () => { replies += 1; return { handled: false, status: "waiting" }; }
    },
    executors: {}
  });
  await control.addRecipients(["customer"]);
  await control.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await control.start();
  await control.tick();
  assert.equal(replies, 1, "the synced account still logged in keeps replying");
  assert.deepEqual(checked, ["synced-account"]);
  await control.tick();
  assert.equal(checked.length, 1, "the account check is throttled between reply polls");
  assert.equal(replies, 2);

  const switchedDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-live-account-switched-"));
  live = { ok: false, reason: "wechat_account_changed" };
  replies = 0;
  const switched = createWechatWorkflowController({
    rootDir: switchedDir, autoReplyDir: path.join(switchedDir, "reply"), activeTouchDir: path.join(switchedDir, "touch"), momentsDir: path.join(switchedDir, "moments"),
    autoSchedule: false, getAccount: () => "synced-account",
    verifyLiveAccount: async () => live,
    reply: {
      prepareWorkflowRecipients: async () => [{ id: "customer", name: "customer-name" }],
      runWorkflowStep: async () => { replies += 1; return { handled: false, status: "waiting" }; }
    },
    executors: {}
  });
  await switched.addRecipients(["customer"]);
  await switched.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await switched.start();
  await switched.tick();
  assert.equal(replies, 0, "a switched WeChat account must not receive automatic replies");
  assert.equal(switched.controlSnapshot().phase, "needs_attention");
  assert.match(switched.status().error, /切换到其他账号/u);

  const unreadableDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-live-account-unreadable-"));
  replies = 0;
  const unreadable = createWechatWorkflowController({
    rootDir: unreadableDir, autoReplyDir: path.join(unreadableDir, "reply"), activeTouchDir: path.join(unreadableDir, "touch"), momentsDir: path.join(unreadableDir, "moments"),
    autoSchedule: false, getAccount: () => "synced-account",
    verifyLiveAccount: async () => ({ ok: false, reason: "wechat_pid_missing" }),
    reply: {
      prepareWorkflowRecipients: async () => [{ id: "customer", name: "customer-name" }],
      runWorkflowStep: async () => { replies += 1; return { handled: false, status: "waiting" }; }
    },
    executors: {}
  });
  await unreadable.addRecipients(["customer"]);
  await unreadable.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await unreadable.start();
  await unreadable.tick();
  assert.equal(replies, 1, "an unreadable account check does not halt the workflow");
  for (const item of [control, switched, unreadable]) await item.pause?.();
}

// 2026-12-02 (每个人发得更快): the next contacts' messages are written while the current one is sent, and each
// contact still gets the message written for them.
async function checkDraftsWrittenAhead() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), 'xiaoxi-draft-ahead-'));
  const people = ['张总', '李总', '王总', '赵总'].map((name, index) => ({ id:`ahead-${index}`, name, remark:name, wechatId:`ahead_${index}`, wechatAccountId:'ahead-account' }));
  const asked = [], sentWhileAsked = [];
  const pause = new AbortController();
  let finishFirstDraft;
  let clock = Date.parse('2026-12-02T02:00:00Z');
  const askedBefore = [];
  const touch = createTouchWorkflow({ dataDir:path.join(root,'touch'), readContacts:()=>people, now:()=>new Date(clock),
    coordinator:{acquire:()=>({ok:true,lock:{owner:'test'}}),release(){}},
    passport:{recordEvent(){},bindTrace(){},writeRunBill(){},recordFailure(){}},
    client:{async draft({result}) {
      asked.push(result.greeting);
      if (asked.length === 1) {
        queueMicrotask(() => pause.abort());
        await new Promise((resolve) => { finishFirstDraft = resolve; });
      }
      return {draft:result.greeting+'，润色好的话。'};
    }},
    execute:async input=>{ sentWhileAsked.push([input.message, asked.length]); return {ok:true,state:{real_send_status:'sent_verified'}}; }
  });
  const payload = touch.prepareWorkflowTask({ script:'您好，介绍一下我们的产品。', contactIds:people.map((person) => person.id), aiPolish:true });
  const paused = await touch.runWorkflowStep({ id:'ahead', payload }, { isEnabled:()=>true, signal:pause.signal });
  assert.equal(paused.status, "pending", "pause releases the executor before a draft is ready");
  assert.equal(sentWhileAsked.length, 0);
  finishFirstDraft();
  for (let step = 0; step < people.length; step += 1) {
    askedBefore.push(asked.map((greeting) => people.findIndex((person) => greeting.includes(person.name))));
    await touch.runWorkflowStep({ id:'ahead', payload }, { isEnabled:()=>true });
    clock += 60_000;
  }
  assert.equal(sentWhileAsked.length, 4, 'everyone is sent');
  // Order, not timing (review 2026-12-02): before each later contact's turn, their message had already been asked for.
  for (let step = 1; step < people.length; step += 1) assert.ok(askedBefore[step].includes(step), `${people[step].name}'s message was written ahead`);
  assert.equal(asked.length, 4, 'each message is written once, never twice');
  sentWhileAsked.forEach(([message], index) => assert.ok(message.startsWith(people[index].name), `${people[index].name} gets the message written for them`));
}

async function checkTouchCopyModes() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), 'xiaoxi-copy-mode-'));
  const contact = { id:'copy-contact', name:'黄总', remark:'湛江港濠酒店黄总', wechatId:'copy_fixture', wechatAccountId:'copy-account' };
  const script = '业务信息  保留空格\n优惠条款[加油]\n\n结束说明。';
  let drafts = 0;
  const messages = [];
  const failures = [];
  const touch = createTouchWorkflow({ dataDir:path.join(root,'touch'), readContacts:()=>[contact],
    coordinator:{acquire:()=>({ok:true,lock:{owner:'test'}}),release(){}},
    passport:{recordEvent(){},bindTrace(){},writeRunBill(){},recordFailure:(_module,_id,failure)=>failures.push(failure)},
    client:{async draft({result}) { drafts++; return {draft:result.greeting+'，润色第一行\n润色第二行。'}; }},
    execute:async input=>{ messages.push(input.message); return {ok:true,state:{real_send_status:'sent_verified'}}; }
  });
  // 2026-11-27 (客户：旧任务一直原文发送): a task saved as original text keeps its signature but is polished too.
  const original = touch.prepareWorkflowTask({script,contactIds:[contact.id]});
  assert.equal(original.aiPolish,false);
  await touch.runWorkflowStep({id:'original',payload:original},{isEnabled:()=>true});
  assert.equal(drafts,1);
  assert.ok(messages[0].includes('润色第一行\n润色第二行'));
  assert.ok(messages[0].startsWith('黄总，'));
  assert.throws(()=>touch.prepareWorkflowTask({script:'字'.repeat(2000),contactIds:[contact.id]}),/保护上限/u);
  const polished = touch.prepareWorkflowTask({script,contactIds:[contact.id],aiPolish:true});
  await touch.runWorkflowStep({id:'polished',payload:polished},{isEnabled:()=>true});
  assert.equal(drafts,2);
  assert.ok(messages[1].includes('\n'));
  // The polish fails: the original text still goes out, counted on the task card and reported (user 2026-11-27).
  const events = []; let draftCalls = 0;
  const unsubscribeDiagnostics = configureDiagnostics({ rootDir: path.join(root, 'diagnostics') }).subscribe((entry) => { if (entry.event === 'draft.polish_failed') events.push(entry); });
  const failing = createTouchWorkflow({ dataDir:path.join(root,'touch-fail'), readContacts:()=>[contact],
    coordinator:{acquire:()=>({ok:true,lock:{owner:'test'}}),release(){}},
    passport:{recordEvent(){},bindTrace(){},writeRunBill(){},recordFailure(){}},
    draftRetry:{delays:[1,1],wait:async()=>{}},
    client:{async draft() { draftCalls++; throw Object.assign(new Error('rate limited'),{code:'AI_RATE_LIMITED'}); }},
    execute:async input=>{ messages.push(input.message); return {ok:true,state:{real_send_status:'sent_verified'}}; }
  });
  const fellBack = await failing.runWorkflowStep({id:'fallback',payload:failing.prepareWorkflowTask({script,contactIds:[contact.id],aiPolish:true})},{isEnabled:()=>true});
  assert.ok(messages.at(-1).endsWith('，'+script), 'the original text goes out when the polish fails');
  assert.equal(draftCalls,3,'a rate limit is retried twice before the original text is used');
  assert.equal(fellBack.progress.polishFallback,1);
  unsubscribeDiagnostics();
  assert.ok(events.some((row)=>row.details?.ai_error_code==='AI_RATE_LIMITED' && row.code==='touch_polish_fallback'), JSON.stringify(events).slice(0, 300));
  const taskDir = path.join(root,'touch','workflow-tasks',require('node:crypto').createHash('sha256').update('original').digest('hex'));
  const bindingPath = path.join(taskDir,'workflow-binding.json');
  const binding = JSON.parse(fs.readFileSync(bindingPath,'utf8'));
  delete binding.copyMode;
  fs.writeFileSync(bindingPath,JSON.stringify(binding));
  const legacy = loadTaskState(taskDir);
  legacy.status='running'; legacy.current_index=0; legacy.next_send_not_before='';
  Object.assign(legacy.results[0],{status:'generated',message:'历史 AI 草稿',retry_blocked:false,send_attempted:false});
  delete legacy.results[0].verified_at;
  saveTaskState(taskDir,legacy);
  const sentBefore = messages.length;
  // Since every touch is polished (2026-11-27), a legacy binding no longer stops the task: the kept draft goes out.
  const legacyRun = await touch.runWorkflowStep({id:'original',payload:original},{isEnabled:()=>true});
  assert.equal(messages.length,sentBefore+1);
  assert.ok(messages.at(-1).endsWith('历史 AI 草稿'));
  assert.equal(JSON.parse(fs.readFileSync(bindingPath,'utf8')).copyMode,'polish');
  const controller = createWechatWorkflowController({rootDir:root,activeTouchDir:path.join(root,'touch'),autoReplyDir:path.join(root,'reply'),momentsDir:path.join(root,'moments'),autoSchedule:false,getAccount:()=>contact.wechatAccountId,
    executors:{touch:{...touch,prepareWorkflowTask:(_id,input)=>touch.prepareWorkflowTask(input)}}});
  try {
    const added = await controller.addTask({type:'touch',payload:{script,contactIds:[contact.id],aiPolish:true}});
    const saved = await controller.getTask(added.task.id);
    assert.equal(saved.task.payload.aiPolish,true);
    assert.equal(controller.status().tasks[0].aiPolish,true);
    await controller.updateTask({id:added.task.id,type:'touch',payload:{...saved.task.payload,aiPolish:false}});
    assert.equal((await controller.getTask(added.task.id)).task.payload.aiPolish,false);
  } finally { await controller.dispose(); }
}

// Runs touch steps until the task finishes: since 2026-11-15 a list that ends with identity skips
// gets one automatic retry round before it reports "completed".
async function finishTouchRun(step, limit = 10) {
  let result;
  for (let i = 0; i < limit && !["completed", "needs_attention"].includes(result?.status); i++) result = await step();
  return result;
}

async function checkTouchStatusDoesNotRecoverActiveSend() {
  // heldPrepared: the executor already wrote its "prepared" mark (right before the click) when
  // the app stopped. Without it, nothing was clicked and the contact is tried again (2026-11-15).
  for (const [multipart, heldPrepared] of [[false, true], [true, true], [false, false], [true, false]]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-touch-status-race-"));
    const dataDir = path.join(root, "touch");
    const id = `${multipart ? "multipart" : "text"}-${heldPrepared ? "prepared" : "preparing"}`;
    const contact = { id: "customer-1", name: "张经理", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
    const payload = { script: "您好，想了解您的设备需求。", contacts: [contact], ...(multipart ? { imageIds: ["image-1"] } : {}) };
    const taskRecord = { id, payload };
    const taskDir = path.join(dataDir, "workflow-tasks", require("node:crypto").createHash("sha256").update(id).digest("hex"));
    let release;
    const progress = [];
    const workflowOptions = {
      dataDir, readContacts: () => [contact],
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      mediaStore: { resolve: () => ({ path: "image-1" }) },
      execute: async (input) => {
        input.onDiagnostic({ stage: input.image ? "read_back" : "prepare_window", phase: "start",
          ...(input.image ? { clipboard_read_attempts: 2, retry_index: 1 } : {}) });
        if (heldPrepared) input.onTransition("prepared");
        if (!release) await new Promise((resolve) => { release = resolve; });
        return { ok: true, state: { real_send_status: "sent_verified" } };
      }
    };
    const workflow = createTouchWorkflow(workflowOptions);
    const running = workflow.runWorkflowStep(taskRecord, { isEnabled: () => true, onProgress: (value) => progress.push(value) });
    for (let attempt = 0; !release && attempt < 100; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(release, `the fake sender must hold the persisted sending state: ${JSON.stringify(release ? null : await running)}`);
    assert.equal(progress.at(-1).stage, "prepare_window", "the running step exposes its stage before the executor returns");
    assert.equal(progress.at(-1).contactIndex, 1);
    for (let poll = 0; poll < 3; poll += 1) {
      workflow.describeSkippedWorkflowTask(taskRecord);
      assert.equal(workflow.canRetryWorkflowTask(taskRecord, payload), false);
    }
    const duringSend = loadTaskState(taskDir);
    assert.equal(duringSend.status, "running", "status polling must not recover a live task");
    assert.equal(duringSend.results[0].status, heldPrepared && !multipart ? "prepared" : "preparing");
    if (multipart) assert.equal(duringSend.results[0].message_parts[0].status, heldPrepared ? "prepared" : "preparing");

    const restartRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-touch-restart-"));
    const restartDir = path.join(restartRoot, "touch", "workflow-tasks", path.basename(taskDir));
    fs.mkdirSync(path.dirname(restartDir), { recursive: true });
    fs.cpSync(taskDir, restartDir, { recursive: true });
    let resent = 0;
    const restarted = createTouchWorkflow({ ...workflowOptions, dataDir: path.join(restartRoot, "touch"),
      execute: async () => {
        if (heldPrepared) throw new Error("interrupted sends must not be repeated");
        resent += 1;
        return { ok: true, state: { real_send_status: "sent_verified" } };
      } });
    const restartResult = await restarted.runWorkflowStep(taskRecord, { isEnabled: () => true });
    const recovered = loadTaskState(restartDir);
    assert.notEqual(restartResult.status, "needs_attention", "a real restart recovers an interrupted send without asking anyone");
    if (heldPrepared) {
      // An interrupted send past "prepared" is counted as sent on restart: never repeated.
      if (!multipart) assert.equal(recovered.results[0].status, "outcome_unknown_skipped");
      assert.equal(recovered.results[0].needs_internal_review, true);
    } else {
      assert.ok(resent >= 1, "a contact interrupted before the click is sent after the restart");
      assert.equal(recovered.results[0].crash_recovered_from, "preparing");
    }

    release();
    const completed = await running;
    assert.equal(completed.status, "completed");
    assert.equal(loadTaskState(taskDir).results[0].status, "sent_verified");
    if (multipart) {
      const imageProgress = progress.find((value) => value.stage === "read_back");
      assert.equal(imageProgress.partKind, "image");
      assert.equal(imageProgress.partIndex, 2);
      assert.equal(imageProgress.textSent, true, "image progress keeps the confirmed text receipt visible");
      assert.equal(imageProgress.readAttempt, 2);
      assert.equal(imageProgress.retryAttempt, 1);
    }
  }
}

async function checkLiveWorkflowRecovery() {
  for (const [waitingReason, reasonCode] of [
    ["wechat_identity_recovery", "search_result_identity_unverified"],
    ["wechat_environment_recovery", "wechat_external_input_detected"],
    ["wechat_pre_send_recovery", "image_paste_not_accepted"],
    ["wechat_operation_busy", "wechat_operation_busy"]
  ]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-live-workflow-"));
    let clock = new Date(2026, 9, 23, 12);
    let release;
    let calls = 0;
    let lastProgress;
    let previousProgress;
    const control = createWechatWorkflowController({
      rootDir: root, activeTouchDir: path.join(root, "touch"), autoReplyDir: path.join(root, "reply"), momentsDir: path.join(root, "moments"),
      autoSchedule: false, now: () => clock, getAccount: () => "test-account",
      onUpdate: (snapshot) => { if (snapshot.currentExecution) lastProgress = snapshot.currentExecution; },
      executors: { touch: {
        prepareWorkflowTask: () => ({ contacts: [{ id: "one" }], script: "fixture" }),
        runWorkflowStep: async (_task, context) => {
          if (++calls > 1) {
            context.onProgress({ stage: "prepare_contact", partKind: "image", textSent: true });
            previousProgress({ stage: "stale_stage", partKind: "image", textSent: false });
            assert.equal(control.status().currentExecution.stage, "prepare_contact", "a previous step cannot replace progress on the same task");
            return { status: "completed", progress: { done: 1, total: 1 } };
          }
          previousProgress = context.onProgress;
          context.onProgress({ stage: "read_back", contactIndex: 1, contactTotal: 1, partKind: "image", partIndex: 2, partTotal: 2, textSent: true,
            readAttempt: 2, retryAttempt: 1, waitUntil: clock.getTime() + 5000 });
          await new Promise((resolve) => { release = resolve; });
          return { status: "pending", progress: { done: 0, total: 1 }, retryAfterMs: 5000, waitingReason, reasonCode,
            recovery: { reason: "正在自动恢复", partKind: "image", textSent: true, attempt: 1, maxAttempts: 2 } };
        }
      } }
    });
    try {
      await control.setReplyEnabled(false);
      const added = await control.addTask({ type: "touch", payload: { contactIds: ["one"], script: "fixture" } });
      await control.start();
      const running = control.tick();
      for (let attempt = 0; !release && attempt < 100; attempt++) await new Promise((resolve) => setImmediate(resolve));
      assert.ok(release);
      assert.equal(lastProgress.taskId, added.task.id);
      assert.equal(lastProgress.stage, "read_back");
      assert.equal(lastProgress.textSent, true);
      assert.equal(lastProgress.readAttempt, 2);
      assert.equal(lastProgress.retryAttempt, 1);
      assert.equal(lastProgress.waitUntil, clock.getTime() + 5000);
      assert.equal(control.status().tasks[0].progress.done, 0, "stage updates never count a partial contact as completed");
      release();
      await running;
      const waiting = control.status();
      assert.equal(waiting.currentExecution, null);
      assert.equal(waiting.phase, "waiting_recovery", "automatic recovery must not be reported as a scheduled appointment");
      assert.equal(waiting.waitingTaskId, added.task.id);
      assert.equal(waiting.tasks[0].waitingReason, waitingReason);
      assert.equal(waiting.tasks[0].reasonCode, reasonCode);
      assert.equal(waiting.tasks[0].recovery.textSent, true, "partial delivery remains visible during recovery waits");
      assert.equal(waiting.tasks[0].recovery.attempt, 1);
      assert.equal(waiting.waitUntil, clock.getTime() + 5000);
      await control.tick();
      assert.equal(calls, 1);
      clock = new Date(clock.getTime() + 5000);
      await control.tick();
      assert.equal(control.status().phase, "completed");
      assert.equal(control.status().currentExecution, null);
      assert.equal(control.status().tasks[0].recovery, undefined);
    } finally { await control.dispose(); }
  }
}

async function checkInterruptedSendRecoveryInSameProcess() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-touch-send-fault-"));
  const dataDir = path.join(root, "touch");
  const contact = { id: "customer-1", name: "张经理", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
  let sends = 0;
  let firstAttention = null;
  const touch = createTouchWorkflow({
    dataDir, readContacts: () => [contact],
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
    passport: { bindTrace() { throw Object.assign(new Error("injected post-persist fault"), { code: "ENOSPC" }); } },
    execute: async () => { sends += 1; throw new Error("the uncertain send must not be repeated"); }
  });
  const controller = createWechatWorkflowController({
    rootDir: root, activeTouchDir: dataDir, autoReplyDir: path.join(root, "reply"), momentsDir: path.join(root, "moments"),
    autoSchedule: false, getAccount: () => "test-account",
    onUpdate: (snapshot) => {
      if (!firstAttention && snapshot.tasks.some((task) => task.status === "needs_attention")) firstAttention = snapshot;
    },
    executors: { touch: { ...touch, prepareWorkflowTask: (_id, input) => touch.prepareWorkflowTask(input) } }
  });
  try {
    const added = await controller.addTask({ type: "touch", payload: { script: "您好，想了解您的设备需求。", contactIds: [contact.id] } });
    await controller.start();
    await controller.tick();
    // The fault hit before the executor ran (still "preparing", 2026-11-15): nothing can have been
    // sent, so the contact is retryable rather than an unknown result needing confirmation.
    assert.equal(firstAttention?.tasks[0]?.status, "needs_attention");
    assert.equal(firstAttention.tasks[0].canRetry, true);
    assert.notEqual(firstAttention.tasks[0].unknownResolution?.required, true,
      "a send that never reached the executor is not an unknown result");
    const taskDir = path.join(dataDir, "workflow-tasks", require("node:crypto").createHash("sha256").update(added.task.id).digest("hex"));
    const recovered = loadTaskState(taskDir);
    assert.equal(recovered.status, "paused");
    assert.equal(recovered.results[0].status, "generated");
    assert.equal(recovered.results[0].crash_recovered_from, "preparing");
    assert.equal(sends, 0, "recovery must not automatically send again");
  } finally {
    await controller.dispose();
  }
}

async function checkClickedAttentionPersistFailureRecovery() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-touch-clicked-fault-"));
  const dataDir = path.join(root, "touch");
  const contact = { id: "customer-1", name: "张经理", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
  let sends = 0;
  let failNextPersist = false;
  let firstAttention = null;
  const originalOpenSync = fs.openSync;
  const touch = createTouchWorkflow({
    dataDir, readContacts: () => [contact],
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
    execute: async ({ onTransition }) => {
      sends += 1;
      onTransition("clicked");
      failNextPersist = true;
      return { ok: false, error: "send receipt unavailable" };
    }
  });
  const controller = createWechatWorkflowController({
    rootDir: root, activeTouchDir: dataDir, autoReplyDir: path.join(root, "reply"), momentsDir: path.join(root, "moments"),
    autoSchedule: false, getAccount: () => "test-account",
    onUpdate: (snapshot) => {
      if (!firstAttention && snapshot.tasks.some((task) => task.status === "needs_attention")) firstAttention = snapshot;
    },
    executors: { touch: { ...touch, prepareWorkflowTask: (_id, input) => touch.prepareWorkflowTask(input) } }
  });
  try {
    await controller.addTask({ type: "touch", payload: { script: "您好，想了解您的设备需求。", contactIds: [contact.id] } });
    fs.openSync = (file, ...args) => {
      if (failNextPersist && String(file).includes("touch_task.json.") && String(file).endsWith(".tmp")) {
        failNextPersist = false;
        throw Object.assign(new Error("injected attention persist failure"), { code: "ENOSPC" });
      }
      return originalOpenSync(file, ...args);
    };
    await controller.start();
    await controller.tick();
    assert.equal(failNextPersist, false, "the fault must reach attention persist");
    assert.equal(firstAttention?.tasks[0]?.status, "needs_attention");
    assert.equal(firstAttention.tasks[0].unknownResolution?.required, true,
      "the first attention snapshot must recover disk clicked despite the changed in-memory status");
    assert.equal(sends, 1, "recovery must not send again");
  } finally {
    fs.openSync = originalOpenSync;
    try {
      await controller.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

// cfe8221b (2026-11-21): 734 contacts skipped as contact_snapshot_changed and the record could not say
// why. Each skip now says which kind of change it was and which fields, never their content.
async function checkSnapshotChangeIsExplained() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-snapshot-change-"));
  const events = [];
  const unsubscribe = configureDiagnostics({ rootDir: path.join(root, "diagnostics") }).subscribe((entry) => {
    if (entry.event === "contact_skipped") events.push(entry.details);
  });
  try {
    const synced = "2026-11-21T10:00:00.000Z";
    let contacts = [1, 2, 3].map((number) => ({ id: `customer-${number}`, name: `客户${number}`, remark: `备注${number}`,
      wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account", syncedAt: synced }));
    let clock = Date.parse("2026-11-21T12:00:00.000Z");
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      passport: { bindTrace() {}, recordEvent() {}, recordFailure() {}, writeRunBill() {} },
      execute: async () => assert.fail("a changed contact is never searched")
    });
    const record = { id: "snapshot-change", payload: workflow.prepareWorkflowTask({ script: "您好", contactIds: contacts.map((contact) => contact.id) }) };
    // After the task was made: one contact deleted, one renamed in the remark, one disabled; all re-synced.
    const resynced = "2026-11-21T11:30:00.000Z";
    contacts = [
      { ...contacts[1], remark: "新备注", syncedAt: resynced },
      { ...contacts[2], allowed: false, syncedAt: resynced }
    ];
    for (let step = 0; step < 6; step += 1) {
      clock += 60 * 60 * 1000;
      if ((await workflow.runWorkflowStep(record, { isEnabled: () => true })).status === "completed") break;
    }
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const results = loadTaskState(taskDir).results;
    assert.deepEqual(results.map((row) => row.reason), [
      "联系人已不在同步的通讯录里，已跳过",
      "联系人资料已变化（名称、备注），为防发错人已跳过",
      "联系人现在不能触达（联系人已停用或禁止触达），已跳过"
    ], "the customer sees what changed");
    const kinds = events.map((details) => details.change_kind);
    assert.deepEqual(kinds.slice(0, 3), ["missing_from_contacts", "identity_changed", "excluded_contact_disabled"]);
    assert.equal(events[1].changed_fields_code, "name.remark", "the changed fields, by name only");
    assert.equal(events[1].contact_resynced, true);
    assert.equal(events[1].snapshot_sync_age_hours, 4, "hours since the task's snapshot was synced (its step runs two hours in)");
    assert.equal(events[1].live_contact_count, 2);
    assert.equal(JSON.stringify(events).includes("新备注"), false, "never the changed text itself");
  } finally { unsubscribe(); }
}

async function checkR008BoundedRecovery() {
  assert.deepEqual(classifyWechatFailureReason("wechat_window_preflight_failed"), {
    reasonCode: "wechat_window_preflight_failed", classification: "environment", attentionScope: "global", known: true
  });
  const circuitPolicy = classifyWechatFailureReason("wechat_search_identity_circuit_open");
  assert.equal(circuitPolicy.known, true);
  assert.equal(circuitPolicy.attentionScope, "global");
  for (const multipart of [false, true]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-recovery-"));
    try {
    const contacts = [1, 2, 3, 4].map((number) => ({
      id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
    }));
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    let attempt = 0;
    let succeed = false;
    let fixedHash = "";
    const bills = [];
    const failures = [];
    const billStore = createTaskPassportStore({ rootDir: path.join(root, "passport") });
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0,
      readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      ...(multipart ? { mediaStore: { validateIds: (ids) => ids, resolve: () => ({ path: "image-1" }) } } : {}),
      passport: { recordEvent() {}, recordFailure: (_module, _id, evidence) => failures.push(evidence), bindTrace() {},
        writeRunBill: (moduleName, id, rows) => bills.push(billStore.writeRunBill(moduleName, id, rows)) },
      execute: async (input) => {
        attempt += 1;
        return succeed === true || succeed === input.contactId
          ? { ok: true, state: { real_send_status: "sent_verified" } }
          : { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
            diagnostics: { rule_id: "search-r008", candidate_set_hash: fixedHash || `candidate-${attempt}` } };
      }
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。",
      contactIds: contacts.map((contact) => contact.id), ...(multipart ? { imageIds: ["image-1"] } : {}) });
    const record = { id: `r008-${multipart}`, payload };
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
    for (const delay of [2000]) { // one retry, then skip (user 2026-11-07)
      const result = await step();
      assert.equal(result.status, "pending");
      assert.equal(result.retryAfterMs, delay);
      assert.equal(loadTaskState(taskDir).current_index, 0);
    }
    assert.equal(failures.length, 0, "retries must not capture failure attachments");
    assert.equal((await step()).status, "pending");
    assert.equal(loadTaskState(taskDir).results[0].status, "identity_skipped");
    assert.equal(loadTaskState(taskDir).results[0].search_evidence.rule_id, "search-r008");
    assert.equal(failures.length, 1, "one final failure per skipped contact");
    assert.equal(failures[0].rawReading.diagnostics.candidate_set_hash, "candidate-2");
    fixedHash = "stable-candidate-set";
    assert.equal((await step()).retryAfterMs, 2000);
    assert.equal((await step()).status, "pending", "unchanged evidence skips after the second read");
    assert.equal(loadTaskState(taskDir).results[1].status, "identity_skipped");
    assert.equal(loadTaskState(taskDir).identity_skip_streak.count, 2);
    assert.equal(failures.length, 2);
    assert.equal((await step()).retryAfterMs, 2000);
    // The first three contacts of the run fail the same way and none went out: the run pauses
    // instead of skipping the rest of the list (user 2026-11-09). The fourth contact is untouched.
    const third = await step();
    assert.equal(third.status, "needs_attention", "three same-cause failures at the start pause the run");
    assert.equal(third.reasonCode, "touch_early_failure_paused");
    assert.equal(third.error, "这台电脑暂时发不出去，问题已经自动上报，不需要您做别的。软件更新修好后，点「继续」接着发剩下的人。");
    assert.equal(loadTaskState(taskDir).status, "paused");
    assert.equal(loadTaskState(taskDir).results[2].status, "identity_skipped");
    assert.equal(loadTaskState(taskDir).current_index, 3, "the fourth contact is next");
    assert.equal(loadTaskState(taskDir).results[3].send_attempted, false, "the fourth contact was not touched");
    assert.equal(loadTaskState(taskDir).identity_skip_streak, undefined, "the pause clears the streak; a continued run needs three new failures");
    assert.equal(failures.length, 4, "one final failure per skipped contact, and the pause itself");
    assert.equal(failures[3].reasonCode, "touch_early_failure_paused");
    assert.equal(workflow.canRetryWorkflowTask(record, payload), true, "the paused run can be continued");
    // Only the fourth contact can be reached; the automatic end-of-list round (2026-11-15) tries the
    // three skipped contacts once more, they fail again and stay skipped.
    succeed = contacts[3].id;
    let finished;
    for (let i = 0; i < 20 && finished?.status !== "completed"; i++) finished = await step();
    assert.equal(finished.status, "completed", JSON.stringify(finished));
    assert.equal(loadTaskState(taskDir).results[3].status, "sent_verified");
    assert.equal(loadTaskState(taskDir).auto_retry_round_done, true);
    assert.deepEqual(loadTaskState(taskDir).results.slice(0, 3).map((row) => [row.status, row.auto_retried]),
      [["identity_skipped", true], ["identity_skipped", true], ["identity_skipped", true]]);
    assert.equal(bills.at(-1).rule_counts["search-r008"], 3);
    const retry = workflow.retrySkippedWorkflowTask(record, [contacts[0].id]);
    assert.equal(retry.ok, true);
    assert.equal(loadTaskState(taskDir).identity_skip_streak, undefined);
    succeed = false;
    fixedHash = "candidate-4";
    const retried = await step();
    assert.equal(retried.retryAfterMs, 2000, "rejoined contact starts identity verification again");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

// 1.3.4/1.3.5 field: WeChat's main window was not recognized, and a 653-contact run (some sent days
// earlier) kept "running" for hours with WeChat untouched. Now, after a one-minute wait (a locked
// screen or a WeChat restart clears by itself), the run pauses on that contact without skipping it; other environment failures pause after three skips even when earlier
// contacts of the list went out.
async function checkWechatWindowPause() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-window-pause-"));
  try {
    const contacts = [1, 2, 3, 4, 5].map((number) => ({
      id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
    }));
    let clock = Date.parse("2026-11-13T00:00:00.000Z");
    let outcome = "window";
    let pointChecks = 0;
    const workflow = createTouchWorkflow({
      inspectSendPoint: async () => { pointChecks += 1; throw new Error("no window reading"); },
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      execute: async () => outcome === "sent" ? { ok: true, state: { real_send_status: "sent_verified" } }
        : { ok: false, send_attempted: false, blocked_reason: outcome === "window" ? "personal_wechat_main_window_not_found" : outcome === "obscured" ? "wechat_send_point_obscured" : "wechat_window_preflight_failed" }
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((contact) => contact.id) });
    const record = { id: "window-pause", payload };
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
    // The first contact goes out, so the run already has a sent contact.
    outcome = "sent";
    assert.equal((await step()).status, "pending");
    assert.equal(loadTaskState(taskDir).results[0].status, "sent_verified");
    // Obscured send button (e.g., incoming voice call popup): wait up to 90s first, then pause if still obscured; never skip or advance.
    outcome = "obscured";
    const obscuredWait = await step();
    assert.equal(obscuredWait.status, "pending", "a transient send-point obstruction waits instead of pausing immediately");
    assert.equal(obscuredWait.waitingReason, "wechat_send_point_obscured_wait");
    assert.equal(obscuredWait.retryAfterMs, 5000);
    assert.equal(obscuredWait.reasonCode, "wechat_send_point_obscured");
    assert.equal(loadTaskState(taskDir).current_index, 1, "the obstruction wait must never advance to the next chat");
    assert.equal(loadTaskState(taskDir).results[1].send_attempted, false);
    const blocked = await step();
    assert.equal(pointChecks, 1, "an unavailable probe cannot unlock the covered point");
    assert.equal(blocked.status, "needs_attention", "a persistent covered send point must stop the current run after the wait window");
    assert.equal(blocked.reasonCode, "wechat_send_point_obscured");
    assert.equal(blocked.progress.verifiedSent, 1);
    assert.equal(loadTaskState(taskDir).current_index, 1, "the obstruction must never advance to the next chat");
    assert.equal(loadTaskState(taskDir).results[1].send_attempted, false);
    assert.equal(loadTaskState(taskDir).results[1].send_point_obscured_started_at, undefined);
    outcome = "window";
    const waiting = await step();
    assert.equal(waiting.status, "pending", "a passing glitch gets a short wait");
    assert.equal(waiting.waitingReason, "wechat_environment_recovery");
    const paused = await step();
    assert.equal(paused.status, "needs_attention");
    assert.equal(paused.reasonCode, "touch_wechat_window_paused");
    assert.match(paused.error, /没有认出电脑上的微信主窗口/u);
    assert.equal(loadTaskState(taskDir).status, "paused");
    assert.equal(loadTaskState(taskDir).current_index, 1, "the same contact is next after 继续");
    assert.equal(loadTaskState(taskDir).results[1].status, "generated", "nothing was skipped");
    assert.equal(loadTaskState(taskDir).results[1].send_attempted, false);
    assert.equal(workflow.canRetryWorkflowTask(record, payload), true, "the paused run can be continued");
    // Another environment failure, after a contact already went out: it still pauses after three skips.
    outcome = "environment";
    let last;
    for (let i = 0; i < 6 && last?.status !== "needs_attention"; i++) last = await step();
    assert.equal(last.status, "needs_attention", JSON.stringify(last));
    assert.equal(last.reasonCode, "touch_early_failure_paused");
    assert.match(last.error, /微信现在用不了/u, "an environment cause tells the customer to check WeChat, not to wait for an update");
    assert.equal(loadTaskState(taskDir).results.filter((row) => row.status === "pre_send_skipped").length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Version B (user decisions 2026-11-15): a logged-out WeChat waits on the contact and goes on by
// itself after login; identity skips get one automatic round at the end; an executor failure
// before the "prepared" mark is a plain pre-send failure, never an assumed send.
async function checkLoginWaitRetryRoundAndPreparing() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-login-retry-"));
  try {
    const contacts = [1, 2, 3].map((number) => ({
      id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
    }));
    let clock = Date.parse("2026-11-16T00:00:00.000Z");
    let plan = {};
    const calls = {};
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      execute: async ({ contactId, onTransition }) => {
        calls[contactId] = (calls[contactId] || 0) + 1;
        const next = (plan[contactId] || []).shift() || "sent";
        if (next === "login") return { ok: false, send_attempted: false, blocked_reason: "wechat_login_required" };
        if (next === "identity") return { ok: false, send_attempted: false, blocked_reason: "search_result_not_opened" };
        if (next === "throw") throw new Error("worker crashed while searching");
        if (next === "throw_after_prepared") { onTransition("prepared"); throw new Error("worker crashed after prepared"); }
        return { ok: true, state: { real_send_status: "sent_verified" } };
      }
    });
    const run = (id) => {
      const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((contact) => contact.id) });
      const record = { id, payload };
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(id).digest("hex"));
      return { record, taskDir, step: async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); } };
    };

    // Logged out: wait on contact 2 (hours if needed), never skip or pause; continue after login.
    plan = { "customer-2": ["login", "login", "login"] };
    const login = run("login-wait");
    assert.equal((await login.step()).status, "pending");
    for (let wait = 0; wait < 3; wait++) {
      const waiting = await login.step();
      assert.equal(waiting.status, "pending", JSON.stringify(waiting));
      assert.equal(waiting.waitingReason, "wechat_login_wait");
      assert.equal(waiting.retryAfterMs, 30_000);
      const row = loadTaskState(login.taskDir).results[1];
      assert.equal(row.status, "generated", "nothing is skipped while WeChat is logged out");
      assert.equal(row.send_attempted, false);
      assert.match(row.reason, /微信已退出登录/u);
    }
    assert.equal((await login.step()).status, "pending", "after login the same contact goes out");
    assert.equal(loadTaskState(login.taskDir).results[1].status, "sent_verified");
    assert.equal(loadTaskState(login.taskDir).results[1].login_wait_started_at, undefined);
    assert.equal((await login.step()).status, "completed");

    // Identity skips get one more round once the list is done.
    plan = { "customer-1": ["identity", "identity"], "customer-2": ["identity", "identity", "identity", "identity"] };
    for (const key of Object.keys(calls)) delete calls[key];
    const retry = run("auto-retry-round");
    const steps = [];
    for (let i = 0; i < 16 && steps.at(-1)?.status !== "completed"; i++) steps.push(await retry.step());
    assert.equal(steps.at(-1).status, "completed", JSON.stringify(steps.map((item) => item.status)));
    assert.ok(steps.some((item) => item.result?.autoRetryQueued === 2), "both skipped contacts are queued again");
    const retriedTask = loadTaskState(retry.taskDir);
    assert.equal(retriedTask.results[0].status, "sent_verified", "the second try reached the contact");
    assert.equal(retriedTask.results[0].auto_retried, true);
    assert.equal(retriedTask.results[1].status, "identity_skipped", "a second failure is final: no third round");
    assert.equal(retriedTask.results[2].status, "sent_verified");
    assert.equal(retriedTask.auto_retry_round_done, true);
    assert.equal(calls["customer-3"], 1, "a sent contact is never sent again by the retry round");
    const queuedStep = steps.find((item) => item.result?.autoRetryQueued);
    assert.equal(queuedStep.waitingReason, "touch_safety_interval", "the round keeps the spacing after the last send");
    assert.ok(queuedStep.retryAfterMs > 0);
    assert.ok(queuedStep.progress.done >= 1, "progress counts finished contacts, it does not rewind to the first retried row");
    // A contact picked by hand after the round starts over: its next failure is uploaded again.
    assert.equal(workflow.retrySkippedWorkflowTask(retry.record, ["customer-2"]).ok, true);
    assert.equal(loadTaskState(retry.taskDir).results[1].auto_retried, undefined);

    // The chat-surface step's prepared window is handed to the executor (2026-11-16), but only
    // when it did not have to switch back from Moments.
    for (const changed of [false, true]) {
      let handed;
      const handWorkflow = createTouchWorkflow({
        dataDir: path.join(root, `hand-${changed}`), now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        restoreChatSurface: async () => ({ ok: true, changed, preparedWindow: { ok: true, pid: 7, hWnd: 8 }, preparedAt: Date.now() }),
        execute: async (input) => { handed = input.preparedWindow; return { ok: true, state: { real_send_status: "sent_verified" } }; }
      });
      const handPayload = handWorkflow.prepareWorkflowTask({ script: "您好", contactIds: [contacts[0].id] });
      await handWorkflow.runWorkflowStep({ id: `hand-${changed}`, payload: handPayload }, { isEnabled: () => true });
      assert.deepEqual(handed, changed ? undefined : { ok: true, pid: 7, hWnd: 8 }, changed ? "after a switch back from Moments the executor prepares again" : "the prepared window is handed over");
    }

    // 2026-11-17 speed-up: after a verified send WeChat is on the chat page, so the next contact of
    // the same task skips the 7.5 s chat-surface restore; after anything else it restores again.
    {
      let restores = 0;
      const outcomes = { [contacts[0].id]: "sent_verified", [contacts[1].id]: "fail", [contacts[2].id]: "sent_verified" };
      const settleWorkflow = createTouchWorkflow({
        dataDir: path.join(root, "settled-surface"), now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        restoreChatSurface: async () => { restores += 1; return { ok: true, changed: false }; },
        execute: async (input) => {
          if (outcomes[input.contactId] === "fail") {
            input.onTransition?.("not_attempted", {});
            return { ok: false, send_attempted: false, blocked_reason: "search_result_not_opened" };
          }
          input.onTransition?.("sent_verified", {});
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
      });
      const settlePayload = settleWorkflow.prepareWorkflowTask({ script: "您好", contactIds: contacts.slice(0, 3).map((item) => item.id) });
      const counts = [];
      for (let step = 0; step < 6 && counts.length < 3; step += 1) {
        const before = restores;
        const result = await settleWorkflow.runWorkflowStep({ id: "settled-surface", payload: settlePayload }, { isEnabled: () => true });
        clock += 10 * 60_000;
        if (result?.waitingReason === "touch_safety_interval" && restores === before && !result?.result) continue;
        counts.push(restores - before);
      }
      assert.equal(counts[0], 1, "the first contact restores the chat surface");
      assert.equal(counts[1], 0, "after a verified send the next contact skips it");
      assert.equal(counts[2], 1, "after a failed contact the next one restores again");
    }

    // Multipart: a crash while a part is still "preparing" leaves that part unsent and retryable.
    const { executeMessageSequence } = require("./touch-message-sequence.cjs");
    const sequenceRow = {};
    const crashed = await executeMessageSequence({ row: sequenceRow, parts: [{ kind: "text", message: "您好" }, { kind: "image", imageId: "a" }],
      persist() {}, isEnabled: () => true, execute: async () => { throw new Error("crash while searching"); } });
    assert.equal(crashed.send_attempted, false);
    assert.equal(crashed.blocked_reason, "executor_exception");
    assert.deepEqual(sequenceRow.message_parts.map((part) => part.status), ["not_attempted", "pending"]);
    const crashedAfterPrepared = await executeMessageSequence({ row: {}, parts: [{ kind: "text", message: "您好" }],
      persist() {}, isEnabled: () => true, execute: async (_part, _index, transition) => { transition("prepared"); throw new Error("crash after prepared"); } });
    assert.equal(crashedAfterPrepared.send_attempted, null, "past the prepared mark the result stays unknown");

    // An executor failure before "prepared" is a pre-send failure (recovered, then skipped as retryable);
    // after "prepared" it stays an assumed send that is never repeated.
    plan = { "customer-1": ["throw", "throw"], "customer-2": ["throw_after_prepared"] };
    const crash = run("executor-crash");
    const recovering = await crash.step();
    assert.equal(recovering.waitingReason, "wechat_pre_send_recovery", JSON.stringify(recovering));
    assert.equal(loadTaskState(crash.taskDir).results[0].status, "generated");
    await crash.step();
    assert.equal(loadTaskState(crash.taskDir).results[0].status, "pre_send_skipped");
    await crash.step();
    assert.equal(loadTaskState(crash.taskDir).results[1].status, "outcome_unknown_skipped", "a crash after prepared is never resent");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function checkR008PassportAttachmentCount() {
  const ocrPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9caRcAAAAASUVORK5CYII=", "base64");
  for (const [ruleId, reasonCode, expectedScreenshots] of [
    ["search-r008", "search_result_identity_unverified", 0],
    ["search-r014", "search_result_identity_unverified", 1],
    ["search-r015", "exact_search_result_not_found", 0]
  ]) {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-passport-"));
  try {
    let screenshots = 0;
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    let reads = 0;
    const temporaryCaptures = [];
    const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
    const logger = configureDiagnostics({ rootDir: path.join(root, "diagnostics") });
    const passport = createTaskPassportStore({ rootDir: path.join(root, "passport"),
      captureScreenshot: () => { screenshots += 1; return Buffer.from("89504e470d0a1a0a", "hex"); } });
    const unsubscribe = logger.subscribe((entry) => passport.observeDiagnostic(entry));
    try {
      const workflow = createTouchWorkflow({
        dataDir: path.join(root, "touch"), now: () => new Date(clock), readContacts: () => [contact], passport,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        execute: async () => {
          const diagnostics = { rule_id: ruleId, candidate_set_hash: `read-${++reads}` };
          if (['search-r008', 'search-r015'].includes(ruleId)) {
            const file = path.join(os.tmpdir(), `xiaoxi-search-capture-${require("node:crypto").randomBytes(16).toString("hex")}.png`);
            fs.writeFileSync(file, ocrPng);
            temporaryCaptures.push(file);
            diagnostics.search_capture_file = file;
          }
          return { ok: false, send_attempted: false, blocked_reason: reasonCode, diagnostics };
        }
      });
      const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: [contact.id] });
      const record = { id: `passport-count-${ruleId}`, payload };
      for (const delay of reasonCode === "search_result_identity_unverified" ? [2000] : []) { // one retry, then skip
        clock += 60 * 60 * 1000;
        assert.equal((await workflow.runWorkflowStep(record, { isEnabled: () => true })).retryAfterMs, delay);
        assert.equal(screenshots, 0, "bounded retries must not consume passport attachments");
      }
      // The end-of-list retry round (2026-11-15) tries the contact once more; its repeat skip is a
      // local warning, so the passport still holds exactly one final failure.
      let finalStep;
      for (let i = 0; i < 6 && finalStep?.status !== "completed"; i++) {
        clock += 60 * 60 * 1000;
        finalStep = await workflow.runWorkflowStep(record, { isEnabled: () => true });
      }
      assert.equal(finalStep.status, "completed");
      assert.equal(screenshots, expectedScreenshots, `${ruleId} must have one final failure with the real diagnostics subscriber`);
      assert.equal(temporaryCaptures.every((file) => !fs.existsSync(file)), true,
        "each transient OCR capture must be removed after the workflow step");
      const passportRoot = path.join(root, "passport", "task-passports", "active_touch");
      const files = fs.readdirSync(passportRoot, { recursive: true }).map(String);
      const screenshotsOnDisk = files.filter((file) => file.endsWith("-screen.png"));
      assert.equal(screenshotsOnDisk.length, 1, "final skip must save exactly one failure screenshot");
      const allPassportEvents = files.filter((file) => file.endsWith("events.jsonl"))
        .flatMap((file) => fs.readFileSync(path.join(passportRoot, file), "utf8").trim().split(/\r?\n/u).map(JSON.parse));
      const finalFailures = allPassportEvents
        .filter((entry) => entry.status === "failed" && entry.attachments?.some((name) => name.endsWith("-screen.png")));
      assert.equal(finalFailures.length, 1, "final identity skip must attach one passport failure record");
      if (ruleId === "search-r008") {
        assert.deepEqual(fs.readFileSync(path.join(passportRoot, screenshotsOnDisk[0])), ocrPng,
          "r008 passport attachment must be the OCR capture, not a fresh main-window screenshot");
        const taskDir = path.join(root, "touch", "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
        assert.doesNotMatch(JSON.stringify(loadTaskState(taskDir)), /search_capture_file|searchCapturePng/u,
          "capture paths and bytes must not enter the task row");
      }
    } finally {
      unsubscribe();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  }
}

async function checkR008PartialSend() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-partial-"));
  try {
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    let textSends = 0;
    let textReads = 0;
    let imageReads = 0;
    const bills = [];
    const billStore = createTaskPassportStore({ rootDir: path.join(root, "passport") });
    const contact = { id: "partial-1", name: "客户一", wechatId: "wxid_partial_1", wechatAccountId: "test-account" };
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), readContacts: () => [contact],
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      mediaStore: { validateIds: (ids) => ids, resolve: () => ({ path: "image-1" }) },
      passport: { bindTrace() {}, recordEvent() {}, recordFailure() {},
        writeRunBill: (moduleName, id, rows) => bills.push(billStore.writeRunBill(moduleName, id, rows)) },
      execute: async ({ message }) => {
        if (!message.startsWith("[图片:")) {
          textReads += 1;
          if (textReads === 1) return { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
            diagnostics: { rule_id: "search-r008", candidate_set_hash: "same-search-result" } };
          textSends += 1;
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
        imageReads += 1;
        return { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
          diagnostics: { rule_id: "search-r008", candidate_set_hash: imageReads === 1 ? "same-search-result" : `image-read-${imageReads}` } };
      }
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: [contact.id], imageIds: ["image-1"] });
    const record = { id: "r008-partial", payload };
    let result;
    clock += 60 * 60 * 1000;
    result = await workflow.runWorkflowStep(record, { isEnabled: () => true });
    assert.equal(result.retryAfterMs, 2000, "text identity failure gets its first recovery delay");
    const seededDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const seededTask = loadTaskState(seededDir);
    seededTask.identity_skip_streak = { rule_id: "search-r008", count: 1 };
    saveTaskState(seededDir, seededTask);
    for (const delay of [2000]) { // one retry, then skip (user 2026-11-07)
      clock += 60 * 60 * 1000;
      result = await workflow.runWorkflowStep(record, { isEnabled: () => true });
      assert.equal(result.retryAfterMs, delay);
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
      assert.equal(loadTaskState(taskDir).results[0].identity_recovery_attempts, [1, 2, 3][[2000, 8000, 20000].indexOf(delay)],
        "the successful text part resets recovery attempts before the image retry");
      if (delay === 2000) assert.equal(loadTaskState(taskDir).identity_skip_streak, undefined);
      assert.deepEqual(workflow.describeSkippedWorkflowTask(record).resumeParts, { verified: 1, total: 2 },
        "a paused card shows the text receipt without counting the contact as fully sent");
    }
    clock += 60 * 60 * 1000;
    result = await workflow.runWorkflowStep(record, { isEnabled: () => true });
    assert.equal(result.result.deliveryStatus, "partial_sent");
    // The end-of-list round (2026-11-15) tries the missing image once more; the text is never resent.
    for (let i = 0; i < 6 && result.status !== "completed"; i++) {
      clock += 60 * 60 * 1000;
      result = await workflow.runWorkflowStep(record, { isEnabled: () => true });
    }
    assert.equal(result.status, "completed");
    assert.ok(imageReads >= 3, "the retry round tried the image again");
    assert.equal(workflow.describeSkippedWorkflowTask(record).resumeParts, undefined);
    assert.equal(textSends, 1, "verified text must never be sent again");
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const row = loadTaskState(taskDir).results[0];
    assert.equal(row.message_parts[0].status, "sent_verified");
    assert.equal(row.status, "identity_skipped");
    assert.equal(row.send_attempted, true);
    assert.equal(row.identity_recovery_attempts, 1);
    assert.match(row.skip_record.blockedReason, /部分内容已发送/u);
    assert.equal(bills.at(-1).reason_counts.partial_sent_search_result_identity_unverified, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A pre-send skip carries what the send driver reported (2026-11-24: image_paste_not_accepted and
// atomic_conversation_changed reached the field reports as a bare code although the driver had said
// which stage failed and how); contact data in the same result never leaves the computer.
async function checkPreSendSkipCarriesDriverEvidence() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-pre-send-evidence-"));
  const events = [];
  const failures = [];
  const unsubscribe = configureDiagnostics({ rootDir: path.join(root, "diagnostics") }).subscribe((entry) => {
    if (entry.event === "contact_skipped") events.push(entry.details);
  });
  try {
    let clock = Date.parse("2026-11-24T00:00:00.000Z");
    const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => [contact],
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      mediaStore: { validateIds: (ids) => ids, resolve: () => ({ path: "image-1" }) },
      passport: { bindTrace() {}, recordEvent() {}, recordFailure: (_module, _id, evidence) => failures.push(evidence), writeRunBill() {} },
      execute: async ({ message }) => message.startsWith("[图片:")
        ? { ok: false, send_attempted: false, blocked_reason: "image_paste_not_accepted", pre_send_retry_exhausted: true,
          driverStage: "paste", paste_method: "ctrl_v", send_button_color: "gray", input_point_source: "composer_uia",
          input_x_ratio: 0.42, clipboardWriteAttempts: 2, source_line: 287, errorType: "TimeoutException", sendAttempted: false,
          conversation_title: "客户一", message: "您好", source_file: "C:/Users/someone/desktop/rpa/x.cjs", conversation_token: "abc123",
          raw_exception: "at line 3", accountId: "wxid_owner", expected: "wxid_customer_1", lastQuery: "13800003333", hint: "13800003333", label: "Tony",
          diagnostics: { paste_wait_ms: 60000, dialog_seen: false, recipient_name: "客户一" } }
        : { ok: true, state: { real_send_status: "sent_verified" } }
    });
    const record = { id: "pre-send-evidence", payload: workflow.prepareWorkflowTask({ script: "您好", contactIds: [contact.id], imageIds: ["image-1"] }) };
    for (let step = 0; step < 6; step += 1) {
      clock += 60 * 60 * 1000;
      if ((await workflow.runWorkflowStep(record, { isEnabled: () => true })).status === "completed") break;
    }
    const failure = failures.find((item) => item.stage === "pre_send");
    assert.ok(failure, "the pre-send skip is recorded");
    assert.deepEqual(failure.rawReading.driver, {
      result: { ok: false, send_attempted: false, blocked_reason: "image_paste_not_accepted", pre_send_retry_exhausted: true,
        driverStage: "paste", paste_method: "ctrl_v", send_button_color: "gray", input_point_source: "composer_uia",
        input_x_ratio: 0.42, clipboardWriteAttempts: 2, source_line: 287, errorType: "TimeoutException", sendAttempted: false },
      diagnostics: { paste_wait_ms: 60000 }
    }, "only named diagnostics: no titles, text, paths, tokens, exception text or unknown keys");
    const event = events.find((details) => details.stage === "pre_send");
    assert.equal(event.pre_send_stage, "paste");
    assert.equal(event.pre_send_error_kind, "TimeoutException");
    assert.equal(event.pre_send_line, 287);
    assert.equal(event.pre_send_attempted, false);
    for (const secret of ["客户一", "您好", "someone", "abc123", "wxid_", "13800003333", "Tony"]) {
      assert.equal(JSON.stringify(failures).includes(secret), false, `passport never holds ${secret}`);
    }
  } finally { unsubscribe(); }
}

async function checkT5FourthReviewExits() {
  for (const kind of ["snapshot", "preclick", "imageformat", "identity", "environment", "recoverable", "unknown"]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), `xiaoxi-t5-exit-${kind}-`));
    try {
      let clock = Date.parse("2026-09-24T00:00:00.000Z");
      let changed = false;
      let imageReads = 0;
      const bills = [];
      const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
      const workflow = createTouchWorkflow({
        dataDir: root, now: () => new Date(clock), random: () => 0,
        readContacts: () => changed ? [{ ...contact, name: "客户二" }] : [contact],
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        mediaStore: { validateIds: (ids) => ids, resolve: () => ({ path: "image-1" }) },
        passport: { bindTrace() {}, recordEvent() {}, recordFailure() {}, writeRunBill: (_module, _id, rows) => bills.push(rows) },
        execute: async ({ message }) => {
          if (!message.startsWith("[图片:")) return { ok: true, state: { real_send_status: "sent_verified" } };
          imageReads += 1;
          if (kind === "unknown") return { ok: false, send_attempted: null, blocked_reason: "outcome_unknown" };
          if (kind === "preclick") return { ok: false, send_attempted: false, blocked_reason: "image_send_pre_click_timeout", pre_send_retry_exhausted: true };
          if (kind === "imageformat") return { ok: false, send_attempted: false, blocked_reason: "image_paste_not_accepted", pre_send_retry_exhausted: true };
          // A logged-out WeChat waits for login (2026-11-15); another environment cause still skips.
          if (kind === "environment") return { ok: false, send_attempted: false, blocked_reason: "wechat_window_not_foreground" };
          if (kind === "recoverable") return { ok: false, send_attempted: false, blocked_reason: "image_existing_draft_clear_failed" };
          return { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
            diagnostics: { rule_id: "search-r008", candidate_set_hash: `image-${imageReads}` } };
        }
      });
      const record = { id: `t5-exit-${kind}`, payload: workflow.prepareWorkflowTask({ script: "您好", contactIds: [contact.id], imageIds: ["image-1"] }) };
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
      const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
      let outcome = await step();
      if (kind === "imageformat") {
        assert.equal(outcome.status, "completed", "exhausted image readback must not restart contact discovery");
        assert.equal(imageReads, 1);
        assert.equal(loadTaskState(taskDir).results[0].message_parts[0].status, "sent_verified");
      }
      if (kind === "snapshot") changed = true;
      if (kind === "unknown") {
        // Move on without counting an unconfirmed image as a verified delivery.
        assert.equal(outcome.status, "completed", "an unknown result never waits for the customer");
        const row = loadTaskState(taskDir).results[0];
        assert.equal(row.send_attempted, null, "the uncertain send outcome is kept");
        assert.equal(row.needs_internal_review, true);
        assert.equal(outcome.progress.verifiedSent, 0);
        assert.match(row.reason, /不会自动重发/u);
        assert.equal(bills.at(-1)[0].reasonCode, "outcome_unknown");
        await step();
        assert.equal(imageReads, 1, "the unconfirmed image is never sent again");
        continue;
      }
      for (let attempt = 0; outcome.status !== "completed" && attempt < 6; attempt += 1) outcome = await step();
      assert.equal(outcome.status, "completed", `${kind} reaches its skip exit`);
      assert.equal(outcome.result.deliveryStatus, "partial_sent", `${kind} response preserves text receipt`);
      const row = loadTaskState(taskDir).results[0];
      assert.equal(row.send_attempted, true, `${kind} row preserves text receipt`);
      assert.match(row.reason, /^部分内容已发送/u, `${kind} reason identifies partial send`);
      assert.match(row.skip_record.blockedReason, /^部分内容已发送/u, `${kind} skip record identifies partial send`);
      assert.match(bills.at(-1)[0].reasonCode, /^partial_sent_/u, `${kind} bill identifies partial send`);
      assert.equal(bills.at(-1)[0].ruleId, kind === "identity" ? "search-r008" : "", `${kind} bill uses only its own identity rule`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

async function checkT5FourthReviewRulesAndEvidence() {
  for (const kind of ["rejoined_success", "other_identity", "diagnostics"]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), `xiaoxi-t5-rule-${kind}-`));
    try {
      let clock = Date.parse("2026-09-24T00:00:00.000Z");
      let succeed = false;
      let reads = 0;
      const bills = [], billRows = [];
      const billStore = createTaskPassportStore({ rootDir: path.join(root, "passport") });
      const failures = [];
      const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
      const workflow = createTouchWorkflow({
        dataDir: root, now: () => new Date(clock), readContacts: () => [contact],
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        passport: { bindTrace() {}, recordEvent() {}, recordFailure: (_module, _id, evidence) => failures.push(evidence),
          writeRunBill: (moduleName, id, rows) => { billRows.push(rows); bills.push(billStore.writeRunBill(moduleName, id, rows)); } },
        execute: async () => succeed ? { ok: true, state: { real_send_status: "sent_verified" } }
          : kind === "other_identity" ? ++reads === 1
            ? { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
              diagnostics: { rule_id: "search-r008", candidate_set_hash: "old-result" } }
            : { ok: false, send_attempted: false, blocked_reason: "search_result_not_opened",
              diagnostics: { candidate_set_hash: "new-result" } }
            : { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
              diagnostics: kind === "diagnostics"
                ? { rule_id: "search-r014", candidate_set_hash: "same", capture_source: "popup",
                  popup_bounds: { left: 300, top: 200, right: 500, bottom: Infinity }, popup_dpi: 120,
                  search_columns: [62, Infinity], popup_candidate_count: 2 }
                : { rule_id: "search-r008", candidate_set_hash: "same" } }
      });
      const record = { id: `t5-rule-${kind}`, payload: workflow.prepareWorkflowTask({ script: "您好", contactIds: [contact.id] }) };
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
      const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
      if (kind === "other_identity") {
        assert.equal((await step()).retryAfterMs, 2000);
        assert.equal((await finishTouchRun(step)).status, "completed");
        assert.equal(billRows.at(-1)[0].ruleId, "", "an identity failure without its own rule must not inherit r008");
        assert.deepEqual(bills.at(-1).rule_counts, {});
        continue;
      }
      assert.equal((await step()).retryAfterMs, 2000);
      assert.equal((await finishTouchRun(step)).status, "completed");
      if (kind === "diagnostics") {
        const evidence = loadTaskState(taskDir).results[0].search_evidence;
        assert.equal(evidence.capture_source, "popup");
        assert.deepEqual(evidence.popup_bounds, { left: 300, top: 200, right: 500 });
        assert.equal(evidence.popup_dpi, 120);
        assert.deepEqual(evidence.search_columns, [62]);
        assert.equal(evidence.popup_candidate_count, 2);
        // The passport keeps the first skip (the retry round's repeat is a local warning).
        const withoutFingerprint = ({ fingerprint: _fingerprint, ...rest }) => rest;
        assert.deepEqual(withoutFingerprint(failures.at(-1).rawReading.diagnostics), withoutFingerprint(evidence));
      } else {
        assert.equal(workflow.retrySkippedWorkflowTask(record, [contact.id]).ok, true);
        succeed = true;
        assert.equal((await step()).status, "completed");
        assert.equal(billRows.at(-1)[0].ruleId, "", "a successful rejoin must not retain the earlier r008 rule");
        assert.deepEqual(bills.at(-1).rule_counts, {});
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
}

async function checkR008EvidencePrivacy(ruleId = "search-r008") {
  const workflowSource = fs.readFileSync(path.join(__dirname, "touch-workflow.cjs"), "utf8");
  assert.match(workflowSource, /const \{ search_capture_file: _captureFile, title_capture_file: _titleFile, \.\.\.safeDiagnostics \} = partOutcome\.diagnostics;\s*partOutcome = \{ \.\.\.partOutcome, diagnostics: safeDiagnostics \};/u,
    "the consumed temp paths (dropdown or title strip) must be removed from the workflow result before diagnostics can propagate");
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-evidence-privacy-"));
  try {
    const secret = "张三客户PLAINTEXT";
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    let reads = 0;
    const failures = [];
    const capturePng = Buffer.from("89504e470d0a1a0a", "hex");
    const unsafeCapture = path.join(root, `xiaoxi-search-capture-${require("node:crypto").randomBytes(16).toString("hex")}.png`);
    fs.writeFileSync(unsafeCapture, capturePng);
    const temporaryCaptures = [];
    const contacts = [1, 2, 3].map((number) => ({
      id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
    }));
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      passport: { bindTrace() {}, recordEvent() {}, recordFailure: (_module, _id, evidence) => failures.push(evidence), writeRunBill() {} },
      execute: async () => {
        const capture = reads === 0 ? unsafeCapture
          : path.join(os.tmpdir(), `xiaoxi-search-capture-${require("node:crypto").randomBytes(16).toString("hex")}.png`);
        if (capture !== unsafeCapture) { fs.writeFileSync(capture, capturePng); temporaryCaptures.push(capture); }
        return {
          ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
          diagnostics: { rule_id: ruleId, candidate_set_hash: `hash-${Math.ceil(++reads / 2)}`, search_capture_file: capture },
          state: { search_evidence: {
            rule_id: ruleId, capture_source: "untrusted_source", popup_dpi: Infinity,
            search_query_type:'name_fallback', fallback_reason:'wechat_id_no_result',
            search_attempts:[{search_query_type:'wechat_id',rule_id:'search-r015',text:secret,
              ocr_observation:{ocr_boxes:[{left:1,top:2,right:3,bottom:4,text:secret}]}},
              {search_query_type:'name_fallback',fallback_reason:'wechat_id_no_result',rule_id:ruleId,ocr_observation:{ocr_boxes:[]}}],
            title_comparison:{expected:{length:3,sha256_16:'1234567890abcdef',text:secret},
              titles:[{length:4,sha256_16:'abcdef1234567890',punctuation_whitespace_width_only:true,text:secret}],
              header:{lines:1,expected_length:3,observed_length:4,first_diff_index:2,expected_class:'han',observed_class:secret,cut:false,text:secret}},
            popup_candidate_count: 2, search_columns: [62, Infinity],
            resolver_mode: "exact_name_contact_section_visual", candidate_point: { x: 240, y: 137, left: 136, top: 130, right: 343, bottom: 144, text: secret },
            click_observation: { x: 240, y: 137, elapsed_ms: 812, over_dropdown: true, header_before: true, header_changed: false,
              dropdown_after_press: true, dropdown_after_retry: true, retry: "attempted", keyboard_language: "0804", note: secret,
              covering: [{ class: "SOGOUSmartAssistant", process: "SGTool", layered: true, transparent: false, topmost: true }, { class: secret, process: secret }] },
            ocr_observation: { visual_lines: [{ text: secret }], uia_candidates: [{ text: `${secret}-uia` }],
              capture_source: "formula_fallback", ocr_boxes: [{ text: secret, left: 1, top: 2, right: 3, bottom: 4,
                char_count: 2, first_class: "han", last_class: "han", boundary_distance: [2], equals_query: true,
                id_length: 10, query_length: 10, id_query_distance: 1, id_first_mismatch: { index: 7, query_class: "number", ocr_class: secret } }] }
          } }
        };
      }
    });
    const record = { id: `${ruleId}-evidence-privacy`, payload: workflow.prepareWorkflowTask({
      script: "您好", contactIds: contacts.map((contact) => contact.id)
    }) };
    let circuit;
    // 20 steps: the list, then the automatic end-of-list retry round (2026-11-15).
    for (let attempt = 0; attempt < 20; attempt += 1) {
      clock += 60 * 60 * 1000;
      circuit = await workflow.runWorkflowStep(record, { isEnabled: () => true });
      if (circuit.status === "completed") break;
    }
    assert.equal(circuit.status, "completed", `all contacts are skipped without stopping the run (${circuit.reasonCode || ""} ${circuit.error || ""})`);
    assert.ok(failures.some((failure) => failure.stage === "search_identity"));
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const task = loadTaskState(taskDir);
    const evidence = task.results[2].search_evidence;
    assert.equal(evidence.search_query_type,'name_fallback');
    assert.equal(evidence.search_attempts[0].rule_id,'search-r015');
    assert.equal(evidence.search_attempts[1].fallback_reason,'wechat_id_no_result');
    assert.equal(evidence.title_comparison.titles[0].punctuation_whitespace_width_only,true);
    assert.deepEqual(evidence.title_comparison.header, { lines:1, expected_length:3, observed_length:4, first_diff_index:2, expected_class:'han', cut:false },
      "the OCR title read keeps counts and classes only");
    assert.deepEqual(evidence.ocr_observation.ocr_boxes[0].id_first_mismatch, { index: 7, query_class: "number", ocr_class: "other" });
    assert.equal(evidence.ocr_observation.ocr_boxes[0].id_query_distance, 1, "the ID distance tells a misread from a stale ID");
    assert.equal(JSON.stringify(task).includes(secret), false, "task state must not retain OCR contact text");
    assert.equal(JSON.stringify(failures).includes(secret), false, "passport failures must not retain OCR contact text");
    assert.equal(JSON.stringify(circuit).includes(secret), false, "circuit diagnostics must not retain OCR contact text");
    assert.equal(JSON.stringify(task).includes("search_capture_file"), false);
    assert.equal(JSON.stringify(failures).includes("search_capture_file"), false);
    assert.equal(JSON.stringify(circuit).includes("search_capture_file"), false);
    assert.equal(fs.existsSync(unsafeCapture), true, "an untrusted screenshot path must never be read or deleted");
    assert.equal(temporaryCaptures.every((file) => !fs.existsSync(file)), true);
    if (ruleId === "search-r008") assert.equal(failures.some((failure) => Buffer.isBuffer(failure.screenshotBytes)
      && failure.screenshotBytes.equals(capturePng)), true, "r008 skip evidence must attach OCR bytes");
    assert.equal(evidence.popup_candidate_count, 2, "state-only numeric evidence must survive the whitelist");
    // A found-but-not-opened contact records which rule picked the row, where it was pressed and what
    // WeChat did after; window names are kept only as short ASCII identifiers (2026-11-24).
    assert.equal(evidence.resolver_mode, "exact_name_contact_section_visual");
    assert.deepEqual(evidence.candidate_point, { x: 240, y: 137, left: 136, top: 130, right: 343, bottom: 144 });
    assert.deepEqual(evidence.click_observation, { x: 240, y: 137, elapsed_ms: 812, over_dropdown: true, header_before: true,
      header_changed: false, dropdown_after_press: true, dropdown_after_retry: true, retry: "attempted", keyboard_language: "0804",
      covering: [{ class: "SOGOUSmartAssistant", process: "SGTool", layered: true, transparent: false, topmost: true },
        { class: "", process: "", layered: false, transparent: false, topmost: false }] }, "click evidence is finite and identifier-only");
    assert.deepEqual(evidence.search_columns, [62]);
    assert.equal(evidence.popup_dpi, undefined, `non-finite ${ruleId} DPI must be omitted`);
    assert.equal(evidence.capture_source, undefined, "capture source must be a known enum value");
    assert.equal(evidence.ocr_observation.ocr_boxes[0].char_count, 2);
    assert.equal(evidence.ocr_observation.ocr_boxes[0].first_class, "han");
    assert.equal(evidence.ocr_observation.ocr_boxes[0].text, undefined,
      "a raw OCR box must be projected through the whitelist");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function checkT5FourthReviewCircuit() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-t5-partial-circuit-"));
  try {
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    let textSends = 0;
    const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), readContacts: () => [contact],
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      mediaStore: { validateIds: (ids) => ids, resolve: () => ({ path: "image-1" }) },
      execute: async ({ message }) => message.startsWith("[图片:")
        ? { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
          diagnostics: { rule_id: "search-r008", candidate_set_hash: "same" } }
        : (textSends += 1, { ok: true, state: { real_send_status: "sent_verified" } })
    });
    const record = { id: "t5-partial-circuit", payload: workflow.prepareWorkflowTask({ script: "您好", contactIds: [contact.id], imageIds: ["image-1"] }) };
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
    assert.equal((await step()).retryAfterMs, 2000);
    const seeded = loadTaskState(taskDir);
    seeded.identity_skip_streak = { rule_id: "search-r008", count: 2 };
    saveTaskState(taskDir, seeded);
    // A third same-rule identity failure no longer opens a circuit: the image is skipped, the
    // text already sent stays sent, and the unattended run finishes.
    const skipped = await step();
    assert.equal(skipped.result.deliveryStatus, "partial_sent");
    assert.equal((await finishTouchRun(step)).status, "completed", "the end-of-list retry round ends the same way");
    const row = loadTaskState(taskDir).results[0];
    assert.equal(row.send_attempted, true);
    assert.match(row.reason, /^部分内容已发送/u);
    assert.equal(textSends, 1, "the sent text is never repeated");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function checkCircuitRejoinKeepsThirdContactRecovery() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-circuit-rejoin-"));
  try {
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    let allowFirst = false;
    const contacts = [1, 2, 3].map((number) => ({
      id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
    }));
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      execute: async ({ contactId }) => allowFirst && contactId === contacts[0].id
        ? { ok: true, state: { real_send_status: "sent_verified" } }
        : { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
          diagnostics: { rule_id: "search-r008", candidate_set_hash: "unchanged" } }
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((contact) => contact.id) });
    const record = { id: "r008-circuit-rejoin", payload };
    const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
    for (let index = 0; index < 2; index += 1) {
      assert.equal((await step()).retryAfterMs, 2000);
      assert.equal((await step()).status, "pending");
    }
    assert.equal((await step()).retryAfterMs, 2000);
    assert.equal((await finishTouchRun(step)).status, "completed", "the third contact is skipped too; no circuit stops the run");
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    assert.equal(loadTaskState(taskDir).results[2].status, "identity_skipped");
    assert.equal(workflow.retrySkippedWorkflowTask(record, [contacts[0].id]).ok, true);
    allowFirst = true;
    let rejoined = await step();
    for (let attempt = 0; rejoined.status !== "completed" && attempt < 4; attempt += 1) rejoined = await step();
    assert.equal(rejoined.status, "completed");
    assert.equal(loadTaskState(taskDir).results[0].status, "sent_verified", "a rejoined contact is sent on the next run");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function checkNonIdentitySkipDropsOldSearchRule() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-old-rule-"));
  try {
    let calls = 0;
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    const bills = [];
    const billStore = createTaskPassportStore({ rootDir: path.join(root, "passport") });
    const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), readContacts: () => [contact],
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      passport: { bindTrace() {}, recordEvent() {}, recordFailure() {},
        writeRunBill: (moduleName, id, rows) => bills.push(billStore.writeRunBill(moduleName, id, rows)) },
      execute: async () => ++calls === 1
        ? { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
          diagnostics: { rule_id: "search-r008", candidate_set_hash: "first" } }
        : { ok: false, send_attempted: false, blocked_reason: "image_send_pre_click_timeout", pre_send_retry_exhausted: true }
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: [contact.id] });
    const record = { id: "r008-old-rule", payload };
    clock += 60 * 60 * 1000;
    assert.equal((await workflow.runWorkflowStep(record, { isEnabled: () => true })).retryAfterMs, 2000);
    clock += 60 * 60 * 1000;
    // Nothing was sent: the pre-send skip is retried once at the end of the list (2026-11-17), fails
    // the same way and the run ends.
    let finished = await workflow.runWorkflowStep(record, { isEnabled: () => true });
    assert.equal(finished.result?.autoRetryQueued, 1);
    for (let step = 0; step < 4 && finished.status !== "completed"; step++) {
      clock += 60 * 60 * 1000;
      finished = await workflow.runWorkflowStep(record, { isEnabled: () => true });
    }
    assert.equal(finished.status, "completed");
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    assert.equal(loadTaskState(taskDir).results[0].skip_record.ruleId, "",
      "a pre-send skip must not carry the previous search rule into its record");
    assert.equal(bills.at(-1).rule_counts["search-r008"], undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function checkOldSearchRuleDoesNotEnterOtherSkipBills() {
  for (const exit of ["snapshot", "manual"]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), `xiaoxi-old-rule-${exit}-`));
    try {
      let calls = 0;
      let changed = false;
      const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
      const bills = [];
      const workflow = createTouchWorkflow({
        dataDir: root, readContacts: () => changed ? [{ ...contact, name: "客户二" }] : [contact],
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        passport: { bindTrace() {}, recordEvent() {}, recordFailure() {}, writeRunBill: (_module, _id, rows) => bills.push(rows) },
        execute: async () => ++calls === 1
          ? { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
            diagnostics: { rule_id: "search-r008", candidate_set_hash: "old" } }
          : { ok: false, send_attempted: null, blocked_reason: "outcome_unknown" }
      });
      const payload = workflow.prepareWorkflowTask({ script: "您好", contactIds: [contact.id] });
      const record = { id: `old-rule-${exit}`, payload };
      assert.equal((await workflow.runWorkflowStep(record, { isEnabled: () => true })).retryAfterMs, 2000);
      if (exit === "snapshot") changed = true;
      // "manual" is now automatic: an unknown outcome is counted as sent without asking anyone.
      assert.equal((await workflow.runWorkflowStep(record, { isEnabled: () => true })).status, "completed");
      assert.equal(bills.at(-1)[0].ruleId, "", `${exit} skip must not inherit r008 rule`);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
}

async function checkIdentityStreakClearsAfterManualOrVerifiedContact() {
  for (const resolution of ["sent", "verified_pre_send_skip"]) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-streak-reset-"));
    try {
      let clock = Date.parse("2026-09-24T00:00:00.000Z");
      const contacts = [1, 2].map((number) => ({
        id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
      }));
      const workflow = createTouchWorkflow({
        dataDir: root, now: () => new Date(clock), readContacts: () => contacts,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        execute: async ({ contactId }) => contactId === contacts[0].id
          ? { ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
            diagnostics: { rule_id: "search-r008", candidate_set_hash: "unchanged" } }
          : resolution === "sent"
            ? { ok: false, send_attempted: null, blocked_reason: "outcome_unknown" }
            : { ok: false, send_attempted: false, blocked_reason: "image_send_pre_click_timeout",
              pre_send_retry_exhausted: true, state: { conversation_verified: true } }
      });
      const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((contact) => contact.id) });
      const record = { id: `r008-streak-${resolution}`, payload };
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
      const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
      assert.equal((await step()).retryAfterMs, 2000);
      assert.equal((await step()).status, "pending");
      assert.equal(loadTaskState(taskDir).identity_skip_streak.count, 1);
      await step();
      assert.equal(loadTaskState(taskDir).identity_skip_streak, undefined,
        "an attempted send (counted as sent when unconfirmed) or a verified pre-send skip proves search is working");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

async function checkRejoinedIdentityStreakStartsEmpty() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-r008-rejoin-streak-"));
  try {
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    const contacts = [1, 2].map((number) => ({
      id: `customer-${number}`, name: `客户${number}`, wechatId: `wxid_customer_${number}`, wechatAccountId: "test-account"
    }));
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      execute: async () => ({ ok: false, send_attempted: false, blocked_reason: "search_result_identity_unverified",
        diagnostics: { rule_id: "search-r008", candidate_set_hash: "unchanged" } })
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((contact) => contact.id) });
    const record = { id: "r008-rejoin-streak", payload };
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
    for (let contact = 0; contact < 2; contact += 1) {
      assert.equal((await step()).retryAfterMs, 2000);
      await step();
    }
    // The automatic end-of-list round (2026-11-15) tries both again; they fail the same way.
    assert.equal((await finishTouchRun(step)).status, "completed");
    assert.equal(loadTaskState(taskDir).identity_skip_streak.count, 2);
    assert.equal(workflow.retrySkippedWorkflowTask(record, contacts.map((contact) => contact.id)).ok, true);
    assert.equal(loadTaskState(taskDir).identity_skip_streak, undefined);
    for (let contact = 0; contact < 2; contact += 1) {
      assert.equal((await step()).retryAfterMs, 2000);
      assert.notEqual((await step()).status, "needs_attention", "rejoined contacts must not inherit the old circuit count");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function checkMissingSearchResultsDoNotTripCircuit() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-search-r015-"));
  try {
    const contacts = [1, 2, 3].map((number) => ({
      id: `missing-${number}`, name: `客户${number}`, wechatId: `wxid_missing_${number}`, wechatAccountId: "test-account"
    }));
    let clock = Date.parse("2026-09-24T00:00:00.000Z");
    const workflow = createTouchWorkflow({
      dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
      coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
      execute: async () => ({ ok: false, send_attempted: false, blocked_reason: "exact_search_result_not_found",
        diagnostics: { rule_id: "search-r015" } })
    });
    const payload = workflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((contact) => contact.id) });
    const record = { id: "missing-search-results", payload };
    for (let index = 0; index < contacts.length; index += 1) {
      clock += 60 * 60 * 1000;
      const result = await workflow.runWorkflowStep(record, { isEnabled: () => true });
      assert.equal(result.status, "pending", "a missing contact never stops the run");
    }
    // The last skip queues the automatic end-of-list round (2026-11-15); it ends the same way.
    const step = async () => { clock += 60 * 60 * 1000; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };
    assert.equal((await finishTouchRun(step)).status, "completed");
    const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
    assert.equal(loadTaskState(taskDir).identity_skip_streak, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function checkFloatingProgress() {
  const windows = [];
  const diagnosticEvents = [];
  const handlers = new Map();
  const listeners = new Map();
  const cursor = { x: 0, y: 0 };
  const screenDisplay = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } }, screenEvents = new Map();
  let mainHideCount = 0, mainShowCount = 0, finishReplyPause = null;
  const spriteMenus = [], neighbourDisplays = [];
  const taskbarProgress = [], trays = [];
  const mainWindow = {
    webContents: { send() {} }, isDestroyed: () => false,
    show() { mainShowCount += 1; }, hide() { mainHideCount += 1; }, focus() {},
    setProgressBar(value) { taskbarProgress.push(value); }
  };
  class ProgressTray {
    constructor() { trays.push(this); }
    setToolTip(text) { this.tooltip = text; }
    setContextMenu(menu) { this.menu = menu.template; }
    destroy() { this.destroyed = true; }
  }
  class ProgressWindow extends EventEmitter {
    constructor(settings) {
      super(); this.settings = settings; this.visible = false; this.destroyed = false;
      this.sent = []; this.topLevel = settings.alwaysOnTop ? "floating" : null;
      this.webContents = Object.assign(new EventEmitter(), { send: (channel, value) => this.sent.push([channel, value]), setWindowOpenHandler() {}, async executeJavaScript() { return true; } });
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setMenu() {}
    setPosition(x, y) { this.position = [x, y]; this.movedWithoutSize = true; }
    setBounds({ x, y, width, height }) { this.position = [x, y]; this.sizes = [...(this.sizes || []), [width, height]]; }
    getSize() { return this.size || [this.settings.width, this.settings.height]; }
    setSize(width, height) { this.size = [width, height]; }
    getPosition() { return this.position || [this.settings.x, this.settings.y]; }
    setIgnoreMouseEvents(ignore) { this.ignoringMouse = ignore; }
    setAlwaysOnTop(on, level) { this.topLevel = on ? level || "floating" : null; }
    maximize() { this.maximized = true; this.emit("maximize"); }
    unmaximize() { this.maximized = false; }
    isMaximized() { return this.maximized === true; }
    setFullScreen(on) { this.fullScreen = on; }
    async loadFile() {}
    showInactive() { this.visible = true; }
    show() { throw new Error("Progress window must not steal WeChat focus"); }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.emit("closed"); }
  }
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-window-"));
  // Double press of the space bar (space-pause-hotkey.cjs), driven by hand here.
  const spaceKey = { starts: 0, stops: 0, listening: false, press: null };
  const begunOperations = [];
  const control = registerWechatWorkflowIpc({
    logger: { event: (...args) => diagnosticEvents.push(args), begin: (...args) => { begunOperations.push(args); return { end() {}, fail() {} }; } },
    createSpacePauseHotkey: ({ onDoubleTap, onActivity }) => {
      spaceKey.press = onDoubleTap; spaceKey.activity = onActivity;
      return { start() { if (!spaceKey.listening) { spaceKey.listening = true; spaceKey.starts += 1; } }, stop() { if (spaceKey.listening) { spaceKey.listening = false; spaceKey.stops += 1; } },
        setSwallow(on) { spaceKey.swallow = on; }, setWatch(on) { spaceKey.watch = on; }, ready: () => spaceKey.listening };
    },
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "test-account", getMainWindow: () => mainWindow,
    executors: { interact: { prepareWorkflowTask: () => ({ payload: { maxPosts: 1 } }) } },
    reply: { pauseWorkflow: () => finishReplyPause?.promise },
    rendererPath: __filename, preloadPath: __filename,
    spritePlaceFile: path.join(rootDir, "sprite-place.json"),
    electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, listener) => listeners.set(name, listener) }, BrowserWindow: ProgressWindow,
      Tray: ProgressTray, Menu: { buildFromTemplate: (template) => ({ template, popup: () => { spriteMenus.push(template); } }) },
      screen: { getPrimaryDisplay: () => screenDisplay, getCursorScreenPoint: () => ({ ...cursor }), getAllDisplays: () => [screenDisplay, ...neighbourDisplays],
        on: (name, listener) => screenEvents.set(name, listener), removeListener: (name, listener) => { if (screenEvents.get(name) === listener) screenEvents.delete(name); } } }
  });
  const event = { sender: mainWindow.webContents };
  await control.addTask({ type: "interact", payload: { maxPosts: 1 } });
  const invoke = (name, payload) => handlers.get(`wechat-workflow:${name}`)(event, payload);
  const refusedResolution = await invoke("resolve-touch-unknown", { id: "missing", resolution: "sent", clickToken: "invalid" });
  assert.equal(refusedResolution.ok, false);
  assert.equal(diagnosticEvents.at(-1)[2].reason, "invalid_click");
  const mismatchedResolution = await invoke("resolve-touch-unknown", {
    id: "missing", resolution: "sent", clickToken: require("node:crypto").randomUUID(),
    clickedTaskId: "missing", clickedResolution: "skip"
  });
  assert.equal(mismatchedResolution.ok, false);
  assert.match(mismatchedResolution.error, /点击的处理结果与提交内容不一致/);
  const refused = await invoke("start", { clickToken: "invalid" });
  assert.equal(refused.ok, false);
  assert.equal(diagnosticEvents.at(-1)[2].reason, "invalid_click");
  assert.equal(diagnosticEvents.at(-1)[2].stage, "click_validation");
  await control.deleteTasks([control.status().tasks[0].id]);
  const noPlan = await invoke("start", { clickToken: require("node:crypto").randomUUID() });
  assert.equal(noPlan.ok, false);
  assert.match(noPlan.error, /没有待执行任务/);
  assert.equal(windows.length, 0, "a start preflight failure must not hide the only error surface behind a progress window");
  assert.equal(mainHideCount, 0, "a start preflight failure must keep the main page visible");
  await control.addTask({ type: "interact", payload: { maxPosts: 1 } });
  const started = await invoke("start", { clickToken: require("node:crypto").randomUUID() });
  assert.equal(started.ok, true);
  assert.equal(windows.length, 1, "starting the unified workflow must automatically create its progress window");
  assert.equal(windows[0].visible, true, "progress must be visible before queued WeChat work begins");
  assert.equal(windows[0].settings.frame, false);
  let closePrevented = false;
  windows[0].emit("close", { preventDefault() { closePrevented = true; } });
  assert.equal(closePrevented, true);
  assert.equal(diagnosticEvents.find((entry) => entry[1] === "floating.close_redirected")?.[2]?.workflow_phase,
    control.controlSnapshot().phase);
  await invoke("show-main");
  assert.equal(windows[0].visible, true, "returning to the main page must retain progress while work is running");
  // A running plan listens for the double space; it pauses exactly like the old "先暂停" link, tells
  // the customer in 小玺's bubble, and the keyboard is let go once paused.
  assert.equal(spaceKey.listening, true, "the hook runs while there is a run to pause");
  assert.equal((await invoke("status")).state.spacePauseReady, true, "小玺 shows the space-bar hint only while the hook works");
  assert.equal(spaceKey.swallow, Boolean(control.status().currentTaskId), "spaces typed in WeChat are only held back while a step runs");
  spaceKey.press();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(control.status().enabled, false, "a double space pauses the run");
  assert.equal(spaceKey.listening, true, "a run paused from the keyboard can be continued from it");
  assert.equal(spaceKey.swallow, false, "a paused run never holds back a space");
  assert.equal(control.status().pauseNotice.kind, "space");
  const spaceLines = windows[0].sent.filter(([channel]) => channel === "wechat-workflow:sprite-say").map(([, line]) => line.text);
  assert.deepEqual(spaceLines.slice(-2), ["收到！做完这一步就停", "已经暂停啦"]);
  assert.ok(diagnosticEvents.some((entry) => entry[1] === "space_pause.requested"));
  assert.equal(begunOperations.filter(([, name]) => name === "pause").at(-1)[2].trigger_code, "space_bar", "a keyboard pause is told apart from a click in the logs");
  spaceKey.press();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(windows[0].sent.filter(([channel]) => channel === "wechat-workflow:sprite-say").length, spaceLines.length, "a late press right after the pause does nothing");
  assert.equal(control.status().enabled, false);
  const realNow = Date.now;
  try {
    let ahead = 3000;
    Date.now = () => realNow() + ahead;
    assert.equal((await invoke("status")).state.resumeReady, true);
    spaceKey.activity("key");
    spaceKey.press();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(control.status().enabled, false, "spaces typed in a sentence do not start the run");
    ahead = 20_000;
    spaceKey.press();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(control.status().enabled, true, "a double space continues the paused run");
    assert.equal(control.status().pauseNotice, null);
    ahead = 60_000;
    spaceKey.activity("mouse");
    assert.equal(control.status().enabled, true, "only a touch is paused for the customer");
  } finally { Date.now = realNow; }
  await invoke("pause");
  assert.equal(control.status().pauseNotice.kind, "manual");
  assert.equal((await invoke("resume", { clickToken: "invalid" })).ok, false, "继续 needs a real click");
  assert.equal((await invoke("resume", { clickToken: require("node:crypto").randomUUID() })).ok, true);
  assert.equal(control.status().enabled, true, "继续 in the bubble continues the run");
  await invoke("pause");
  await invoke("start", { clickToken: require("node:crypto").randomUUID() });
  assert.equal(spaceKey.listening, true, "starting again listens again");
  await invoke("pause");
  assert.equal(spaceKey.listening, false);
  await invoke("show-main");
  assert.equal(windows[0].visible, true, "小玺 stays on screen when nothing runs (user decision 2026-10-30)");
  const synced = await control.runContactSync(async () => {
    assert.equal(windows[0].visible, true, "contact synchronization also requires a visible progress window");
    return { ok: true, state: { contact_count: 3, last_stage: "synced" } };
  }, () => ({ last_stage: "waiting_login_window" }));
  assert.equal(synced.ok, true);
  const status = await invoke("status");
  assert.equal(status.state.contactSync.running, false);
  assert.equal(status.state.contactSync.contactCount, 3);
  assert.equal(windows.length, 1, "all task types reuse one floating window");
  // The mascot (user decisions 2026-11-08): always on screen, standing on the bottom edge at the right; clicks pass
  // through its transparent parts, it can be picked up and dropped, and every feature reports what runs.
  const sprite = windows[0];
  assert.equal(sprite.settings.transparent, true);
  assert.equal(sprite.settings.x, 1920 - 400 - 6); assert.equal(sprite.settings.y, 1080 - 260);
  assert.equal(sprite.ignoringMouse, true, "transparent parts let clicks through");
  // 2026-11-02: a maximized 小玺 sat at the top-left, would not drag and turned into a white block.
  assert.equal(sprite.settings.maximizable, false, "小玺 cannot be maximized");
  assert.equal(sprite.settings.fullscreenable, false, "小玺 cannot go full screen");
  sprite.maximize();
  assert.equal(sprite.isMaximized(), false, "a maximize that slips through is undone at once");
  const spriteEvent = { sender: sprite.webContents };
  listeners.get("wechat-workflow:sprite-interactive")(spriteEvent, true);
  assert.equal(sprite.ignoringMouse, false, "小玺 and its bubble take clicks while the pointer is on them");
  listeners.get("wechat-workflow:sprite-interactive")(event, false);
  assert.equal(sprite.ignoringMouse, false, "only 小玺's own window can change that");
  // Held and let go without moving: a click, nothing saved.
  Object.assign(cursor, { x: 1800, y: 500 });
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  assert.deepEqual(await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent), { moved: false });
  assert.equal(fs.existsSync(path.join(rootDir, "sprite-place.json")), false);
  // Held and moved: the window follows the pointer at the same offset (2026-10-30: a quick drag lost it before).
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  Object.assign(cursor, { x: 1500, y: 540 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(sprite.sent.some(([channel]) => channel === "wechat-workflow:sprite-drag"), "the pet is told how it is being swung");
  sprite.position = [1920 - 400 - 6 - 300, 820 - 180];
  await new Promise((resolve) => setTimeout(resolve, 150));
  const dropped = await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
  assert.equal(dropped.moved, true);
  assert.equal(sprite.getPosition()[1], 1080 - 260, "let go in the air, it lands on the bottom edge");
  assert.equal(typeof JSON.parse(fs.readFileSync(path.join(rootDir, "sprite-place.json"), "utf8")).x, "number");
  assert.equal(JSON.parse(fs.readFileSync(path.join(rootDir, "sprite-place.json"), "utf8")).y, undefined, "only left-right is kept");
  // Caught again while falling: the fall stops at once and the window stays in the hand.
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  Object.assign(cursor, { x: 1300, y: 200 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  sprite.position = [1000, 100];
  const falling = handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
  await new Promise((resolve) => setTimeout(resolve, 40));
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  assert.equal((await falling).caught, true, "the first letting-go learns it was caught");
  const held = sprite.getPosition();
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.deepEqual(sprite.getPosition(), held, "nothing else moves it while held");
  assert.ok(held[1] < 1080 - 260, "still in the air");
  assert.equal((await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent)).moved, true, "letting go without moving still drops it");
  assert.equal(sprite.getPosition()[1], 1080 - 260);
  // Customer PC 2026-11-09: it fell behind the taskbar. It stays above the taskbar, and when the taskbar is set to
  // auto-hide (Windows then reports the whole screen as free) it moves back up to where it can be seen.
  assert.equal(sprite.topLevel, "screen-saver", "above the taskbar");
  Object.assign(screenDisplay, { bounds: { x: 0, y: 0, width: 1920, height: 1080 } });
  screenEvents.get("display-metrics-changed")();
  assert.equal(sprite.getPosition()[1], 1080 - 64 - 260, "room left where an auto-hidden taskbar pops up");
  Object.assign(screenDisplay, { workArea: { x: 0, y: 0, width: 1920, height: 1032 } });
  screenEvents.get("display-metrics-changed")();
  assert.equal(sprite.getPosition()[1], 1032 - 260, "with a visible taskbar it stands right on it");
  delete screenDisplay.bounds; screenDisplay.workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  // Customer PC 2026-11-09: on a scaled screen a bare move let Windows grow the window, so 小玺 sank lower on every drop.
  assert.equal(sprite.movedWithoutSize, undefined, "every move of 小玺 also fixes its size");
  assert.ok(sprite.sizes.length > 3 && sprite.sizes.every(([w, h]) => w === 400 && h === 260));
  sprite.size = [400, 311]; sprite.emit("resize");
  assert.deepEqual(sprite.size, [400, 260], "a size Windows changed on its own is put back");
  // Customer feedback 2026-11-12「悬浮宠物碍事，需要可以鼠标右键隐藏退出，以及靠近左右侧贴边隐藏」.
  // Dragged mostly past the right edge and let go: it tucks in there, only a strip showing, and stays put.
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  Object.assign(cursor, { x: 1918, y: 700 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  sprite.position = [1920 - 400 + 120, 600];
  const tucked = await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
  assert.equal(tucked.docked, "right");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(sprite.getPosition(), [1920 - 254 - 46, 1080 - 260], "only a strip shows at the right edge, on the ground");
  assert.equal(JSON.parse(fs.readFileSync(path.join(rootDir, "sprite-place.json"), "utf8")).dock, "right", "the hiding place is kept");
  assert.deepEqual(sprite.sent.filter(([channel]) => channel === "wechat-workflow:sprite-dock").at(-1)[1], { side: "right", revealed: false });
  assert.deepEqual(await handlers.get("wechat-workflow:sprite-walk")(spriteEvent, -200), { moved: 0 }, "it does not stroll out of its hiding place");
  // The pointer on the strip brings it out; a moment after the pointer leaves it slides back.
  listeners.get("wechat-workflow:sprite-peek")(spriteEvent, true);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(sprite.getPosition()[0], 1920 - 400 - 6, "it leans out whole");
  listeners.get("wechat-workflow:sprite-peek")(spriteEvent, false);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.equal(sprite.getPosition()[0], 1920 - 254 - 46, "and tucks back in");
  // The right-click menu: come out again, tuck into the side, or hide 小玺 until the next launch.
  listeners.get("wechat-workflow:sprite-menu")(spriteEvent);
  assert.deepEqual(spriteMenus.at(-1).filter((item) => item.label).map((item) => item.label), ["回到软件", "从边上出来", "先隐藏小玺（重新打开软件会再出来）"]);
  spriteMenus.at(-1).find((item) => item.label === "从边上出来").click();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(sprite.getPosition()[0], 1920 - 400 - 6, "out again at its usual place");
  assert.equal(JSON.parse(fs.readFileSync(path.join(rootDir, "sprite-place.json"), "utf8")).dock, undefined);
  listeners.get("wechat-workflow:sprite-menu")(spriteEvent);
  assert.ok(spriteMenus.at(-1).some((item) => item.label === "藏到右边"), "near the right it offers the right side");
  spriteMenus.at(-1).find((item) => item.label?.startsWith("先隐藏小玺")).click();
  assert.equal(sprite.visible, false, "hidden");
  await control.showSprite();
  assert.equal(sprite.visible, false, "work starting on its own does not bring a hidden 小玺 back this session");
  await invoke("show-floating");
  assert.equal(sprite.visible, true, "asking for the progress brings it back");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const dockState = () => handlers.get("wechat-workflow:sprite-dock-state")(spriteEvent);
  // A press on the tucked 小玺 without moving (a click, the double-click back to the app) leaves it tucked.
  listeners.get("wechat-workflow:sprite-menu")(spriteEvent);
  spriteMenus.at(-1).find((item) => item.label === "藏到右边").click();
  await wait(300);
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  assert.deepEqual(await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent), { moved: false });
  assert.deepEqual(await dockState(), { side: "right", revealed: false }, "a click leaves it tucked; the page can ask at load");
  assert.equal(sprite.getPosition()[0], 1920 - 254 - 46);
  Object.assign(cursor, { x: 1918, y: 1000 });
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  Object.assign(cursor, { x: 1888 });
  await wait(40);
  const pulledIn = await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
  assert.equal(pulledIn.docked, undefined, "an inward drag must open 小玺 even if part of it still overhangs the edge");
  assert.deepEqual(await dockState(), { side: null, revealed: false });
  assert.equal(JSON.parse(fs.readFileSync(path.join(rootDir, "sprite-place.json"), "utf8")).dock, undefined);
  // Dragged past the left edge: it tucks in there with the layout mirrored, so leaning out keeps the bubble on screen.
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  Object.assign(cursor, { x: 0, y: 700 }); // pushed against the left edge, held a little inside 小玺
  await wait(60);
  assert.deepEqual(await dockState(), { side: null, revealed: false }, "pulled out of its hiding place by moving");
  const leftDrop = await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
  assert.equal(leftDrop.docked, "left");
  await wait(300);
  assert.deepEqual(sprite.getPosition(), [-146 + 46, 1080 - 260], "a strip of it shows at the left edge");
  listeners.get("wechat-workflow:sprite-peek")(spriteEvent, true);
  await wait(300);
  assert.equal(sprite.getPosition()[0], 0, "it leans out with its bubble to the right, on screen");
  assert.deepEqual(await dockState(), { side: "left", revealed: true });
  // A pointer still resting on 小玺 keeps it out; it tucks back once the pointer is off it.
  Object.assign(cursor, { x: 40, y: 1000 });
  listeners.get("wechat-workflow:sprite-peek")(spriteEvent, false);
  await wait(1500);
  assert.equal(sprite.getPosition()[0], 0, "no in-and-out while the pointer is on it");
  Object.assign(cursor, { x: 900, y: 500 });
  await wait(1400);
  assert.equal(sprite.getPosition()[0], -146 + 46);
  listeners.get("wechat-workflow:sprite-menu")(spriteEvent);
  spriteMenus.at(-1).find((item) => item.label === "从边上出来").click();
  await wait(300);
  assert.equal(sprite.getPosition()[0], 0, "out again at the left edge of the screen");
  // Another screen right of this one: that side is no edge, 小玺 just crosses over and lands.
  neighbourDisplays.push({ bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 } });
  listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
  Object.assign(cursor, { x: cursor.x + 1720, y: 700 });
  await wait(60);
  const crossed = await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
  assert.equal(crossed.docked, undefined, "no tucking against a neighbouring screen");
  neighbourDisplays.length = 0;
  assert.deepEqual(await dockState(), { side: null, revealed: false });
  const hidesBefore = mainHideCount;
  await control.showSprite();
  assert.equal(mainHideCount, hidesBefore, "showing 小玺 keeps the main window");
  control.setExternalActivity("nurture", { title: "正在养号 · 抖音号", detail: "正在刷视频" });
  assert.deepEqual((await invoke("status")).state.external.map((item) => item.kind), ["nurture"]);
  control.setExternalActivity("nurture", null);
  assert.equal(sprite.visible, true, "小玺 stays when nothing runs");
  control.say({ text: "视频做好啦～", sub: "去成片中心看看吧", mood: "done" });
  assert.deepEqual(sprite.sent.filter(([channel]) => channel === "wechat-workflow:sprite-say").at(-1)[1], { text: "视频做好啦～", sub: "去成片中心看看吧", mood: "done" });
  screenDisplay.workArea = { x: 0, y: 0, width: 1120, height: 720 };
  screenEvents.get("display-metrics-changed")();
  const beforeRun = sprite.getPosition();
  assert.equal((await invoke("start", { clickToken: require("node:crypto").randomUUID() })).ok, true);
  assert.equal(sprite.visible, true, "a narrow/full-screen WeChat shows the top thin progress strip instead of hiding");
  assert.deepEqual(sprite.getPosition(), [330, 0], "strip centered in top band");
  assert.deepEqual(sprite.sizes.at(-1), [460, 30], "strip fits strictly above WeChat header band");
  assert.deepEqual(await dockState(), { side: null, revealed: false, strip: true });
  assert.equal(sprite.ignoringMouse, true, "strip always lets clicks pass through to WeChat");
  listeners.get("wechat-workflow:sprite-interactive")(spriteEvent, true);
  assert.equal(sprite.ignoringMouse, true, "strip stays click-through even if hovered");
  assert.match(trays.at(-1).tooltip, /微信拓客运行中/);
  assert.ok(taskbarProgress.at(-1) >= 0);
  assert.equal((await invoke("status")).state.progressInTaskbar, true);
  const showsBeforePause = mainShowCount;
  finishReplyPause = Promise.withResolvers();
  trays.at(-1).menu.find((item) => item.label === "暂停并查看进度").click();
  await wait(0);
  assert.equal(mainShowCount, showsBeforePause, "do not show details while the reply pause is still pending");
  assert.equal(sprite.visible, true);
  finishReplyPause.resolve();
  await wait(0);
  assert.equal(mainShowCount, showsBeforePause + 1);
  assert.equal(sprite.visible, true);
  assert.deepEqual(sprite.getPosition(), beforeRun);
  assert.deepEqual(sprite.sizes.at(-1), [400, 260]);
  assert.equal(trays.at(-1).destroyed, true);
  assert.equal(taskbarProgress.at(-1), -1);
  assert.equal((await invoke("start", { clickToken: require("node:crypto").randomUUID() })).ok, true, "the paused task can resume");
  await invoke("pause");
  // A laptop (1920 at 150%, user 2026-12-07「宠物始终在，放到最右边」): 小玺 stays, alone at the bottom-right corner.
  {
    const { SPRITE_COMPACT, spriteGround: ground } = require("./floating-progress-window.cjs");
    screenDisplay.workArea = { x: 0, y: 0, width: 1280, height: 688 };
    screenEvents.get("display-metrics-changed")();
    const beforeLaptopRun = sprite.getPosition(), traysBefore = trays.length;
    assert.equal((await invoke("start", { clickToken: require("node:crypto").randomUUID() })).ok, true);
    assert.equal(sprite.visible, true, "小玺 is still on screen during the task");
    assert.deepEqual(sprite.getPosition(), [1280 - SPRITE_COMPACT.width - 6, ground(screenDisplay)], "at the bottom-right corner");
    assert.deepEqual(sprite.sizes.at(-1), [SPRITE_COMPACT.width, SPRITE_COMPACT.height], "only as wide as 小玺");
    assert.ok(sprite.getPosition()[0] >= 1120 + 6, "clear of WeChat");
    assert.equal((await invoke("status")).state.progressInTaskbar, false);
    assert.equal(trays.length, traysBefore, "no tray icon while 小玺 shows the progress");
    assert.deepEqual(await dockState(), { side: null, revealed: false, compact: true });
    // The guard keeps checking every 200 ms: standing still there it is not moved again.
    const placed = sprite.sizes.length;
    await wait(450);
    assert.equal(sprite.sizes.length, placed, "no re-placing while it stands at the corner");
    // Dragged during the task it stays put: there is no other place clear of WeChat.
    listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
    Object.assign(cursor, { x: cursor.x - 500, y: 300 });
    await wait(60);
    await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent);
    assert.deepEqual(sprite.getPosition(), [1280 - SPRITE_COMPACT.width - 6, ground(screenDisplay)], "not dragged over WeChat");
    await invoke("pause");
    assert.deepEqual(sprite.getPosition(), beforeLaptopRun, "back where it was after the task");
    assert.deepEqual(sprite.sizes.at(-1), [400, 260], "with its card beside it again");
    assert.deepEqual(await dockState(), { side: null, revealed: false });
  }
  // Narrow high-DPI desktop (1260x840@200%, 792 workArea height): starts in Tier 3 strip,
  // stays visible + click-through + un-draggable, and upgrades live across Tier 2 <-> Tier 1.
  {
    const { SPRITE_COMPACT, SPRITE_STRIP, spriteGround: ground } = require("./floating-progress-window.cjs");
    screenDisplay.workArea = { x: 0, y: 0, width: 1260, height: 792 };
    screenEvents.get("display-metrics-changed")();
    const beforeNarrowRun = sprite.getPosition();
    assert.equal((await invoke("start", { clickToken: require("node:crypto").randomUUID() })).ok, true);
    assert.equal(sprite.visible, true);
    assert.deepEqual(sprite.getPosition(), [400, 0]);
    assert.deepEqual(sprite.sizes.at(-1), [460, SPRITE_STRIP.height]);
    assert.equal(sprite.ignoringMouse, true);
    assert.deepEqual(await dockState(), { side: null, revealed: false, strip: true });
    listeners.get("wechat-workflow:sprite-drag-start")(spriteEvent);
    Object.assign(cursor, { x: cursor.x + 120, y: 200 });
    await wait(60);
    assert.deepEqual(await handlers.get("wechat-workflow:sprite-drag-end")(spriteEvent), { moved: false }, "strip cannot be dragged");
    const stripPlaced = sprite.sizes.length;
    await wait(250);
    assert.equal(sprite.sizes.length, stripPlaced, "strip does not flicker on yield ticks");
    screenDisplay.workArea = { x: 0, y: 0, width: 1280, height: 688 };
    screenEvents.get("display-metrics-changed")();
    assert.deepEqual(sprite.getPosition(), [1280 - SPRITE_COMPACT.width - 6, ground(screenDisplay)]);
    assert.deepEqual(await dockState(), { side: null, revealed: false, compact: true });
    screenDisplay.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    screenEvents.get("display-metrics-changed")();
    assert.deepEqual(sprite.sizes.at(-1), [400, 260]);
    assert.deepEqual(await dockState(), { side: null, revealed: false });
    await invoke("pause");
    assert.deepEqual(sprite.getPosition(), [beforeNarrowRun[0], 1040 - 260], "restores saved x on current display ground after task");
  }
  screenDisplay.workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  await control.dispose();
  assert.equal(screenEvents.size, 0, "screen listeners go away with the window");
  // The place is used again next time.
  const again = registerWechatWorkflowIpc({ logger: { event() {} }, rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "test-account", getMainWindow: () => mainWindow, executors: {}, rendererPath: __filename, preloadPath: __filename,
    spritePlaceFile: path.join(rootDir, "sprite-place.json"),
    electron: { ipcMain: { handle() {}, on() {} }, BrowserWindow: ProgressWindow, screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) } } });
  await again.showSprite();
  assert.equal(windows.at(-1).settings.x, JSON.parse(fs.readFileSync(path.join(rootDir, "sprite-place.json"), "utf8")).x, "it comes back where it was dropped");
  assert.equal(windows.at(-1).settings.y, 1080 - 260, "and stands on the bottom edge");
  await again.dispose();
}

async function checkDiagnosticLoggerFailureIsolation() {
  const boom = () => { throw new Error("logger_down"); };
  const variants = [
    ["none", undefined],
    ["event-and-begin", { event: boom, begin: boom }],
    ["operation", { event: boom, begin: () => ({ end: boom, fail: boom }) }],
    ["getter", new Proxy({}, { get: boom })]
  ];
  let baseline;
  for (const [name, logger] of variants) {
    const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-log-fail-"));
    let pauseFails = false;
    const reply = { pauseWorkflow: async () => { if (pauseFails) throw new Error("pause_error"); } };
    const control = createWechatWorkflowController({
      rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"),
      momentsDir: path.join(rootDir, "moments"), autoSchedule: false, getAccount: () => "test-account",
      logger, reply,
      executors: { interact: {
        prepareWorkflowTask: (_id, payload) => ({ payload }), canRetryWorkflowTask: () => true,
        runWorkflowStep: async (task) => ({ status: "needs_attention", reasonCode: "test_retry", error: "test", progress: task.progress })
      } }
    });
    const added = await control.addTask({ type: "interact", payload: { maxPosts: 1 } });
    await control.start(); await control.tick();
    await control.retryTask(added.task.id, true);
    const afterRetryTask = control.status().tasks[0].status;
    await control.start(); await control.tick();
    await control.retryAll(true);
    const afterRetryAll = control.status().tasks[0].status;
    await control.start();
    pauseFails = true;
    await assert.rejects(control.pause(), /pause_error/, `${name}: operation.fail must preserve the original error`);
    pauseFails = false;
    await control.start(); await control.pause();
    const afterPause = control.controlSnapshot();
    await control.start(); await control.dispose();
    const afterDispose = control.controlSnapshot();
    const result = { afterRetryTask, afterRetryAll, afterPause, afterDispose };
    assert.equal(afterDispose.enabled, false, `${name}: dispose must disable workflow even if logging fails`);
    if (baseline) assert.deepEqual(result, baseline, `${name}: logging failure changed a control outcome`);
    else baseline = result;
  }
}

async function checkRetryAndContinueIpc() {
  const click = () => require("node:crypto").randomUUID();
  async function fixture(rows, { reply = false, loading } = {}) {
    const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-retry-continue-"));
    const handlers = new Map(), windows = [], skippedCalls = [], skippedSelections = [], controlEvents = [];
    let mainHideCount = 0, mainShowCount = 0;
    let replyPauseCalls = 0;
    const mainWindow = { webContents: { send() {} }, isDestroyed: () => false,
      show() { mainShowCount += 1; }, hide() { mainHideCount += 1; }, focus() {} };
    class ProgressWindow extends EventEmitter {
      constructor(settings) {
        super(); this.visible = false; this.destroyed = false; this.position = [settings.x, settings.y];
        this.webContents = Object.assign(new EventEmitter(), { send() {}, setWindowOpenHandler() {}, async executeJavaScript() { return true; } });
        windows.push(this);
      }
      isDestroyed() { return this.destroyed; }
      isVisible() { return this.visible; }
      setMenu() {} getPosition() { return this.position; } async loadFile() { if (loading) await loading; }
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      destroy() { this.destroyed = true; this.emit("closed"); }
    }
    const rowFor = (task) => rows.find((row) => row.title === task.title);
    const touch = {
      prepareWorkflowTask: (_id, input) => ({ contacts: input.contactIds.map((id) => ({ id })), script: input.script }),
      canRetryWorkflowTask: (task) => rowFor(task)?.retryable === true,
      describeUnknownWorkflowTask: (task) => rowFor(task)?.unknown ? { required: true, contactLabel: "test", partKind: "text" } : null,
      describeSkippedWorkflowTask: (task) => ({ skipped_records: rowFor(task)?.skipped
        ? [{ contactId: `${task.title}-contact`, retryable: true, status: "pre_send_skipped" }] : [] }),
      retrySkippedWorkflowTask: (task, contactIds) => {
        skippedCalls.push(task.title);
        skippedSelections.push(contactIds);
        if (rowFor(task)?.skipFails) return { ok: false, blocked_reason: "retry_skipped_empty", error: "没有可重试的跳过联系人" };
        return { ok: true, task: { current_index: 0, total: 1 }, retriedCount: 1, excludedCount: 0 };
      }
    };
    const replyExecutor = { prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => ({ handled: false }), pauseWorkflow: async () => { replyPauseCalls += 1; } };
    const options = { rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"),
      momentsDir: path.join(rootDir, "moments"), autoSchedule: false, getAccount: () => "test-account",
      logger: { event: (_module, name, details, metadata) => controlEvents.push({ name, details, code: metadata?.code }),
        begin: (_module, name, details) => { controlEvents.push({ name: `${name}.started`, details });
          return { end() {}, fail() {} }; } },
      executors: { touch }, ...(reply ? { reply: replyExecutor } : {}) };
    const setup = createWechatWorkflowController(options);
    for (const row of rows) await setup.addTask({ type: "touch", title: row.title, payload: { contactIds: [`${row.title}-contact`], script: "test" } });
    if (reply) { await setup.addRecipients(["reply-contact"]); await setup.setReplyEnabled(true); } // auto reply is off by default (2026-12-03)
    await setup.dispose();
    const stateFile = path.join(rootDir, "wechat_workflow", "state.json");
    const stored = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    for (const task of stored.tasks) {
      task.status = rowFor(task).status;
      if (rowFor(task).accountName) task.accountName = rowFor(task).accountName;
      else if (rowFor(task).accountName === "") delete task.accountName;
      if (task.status === "completed") task.progress = { done: 1, total: 1 };
      // The customer already said 「这些人不再重试」, so reply may run (2026-11-18 rule).
      if (rowFor(task).settled) task.skippedSettledAt = new Date().toISOString();
      if (task.status === "completed") task.completedAt = rowFor(task).completedAt || new Date().toISOString();
      // Finished by this version unless the row is left from an older one.
      if (task.status === "completed" && !rowFor(task).legacy) task.skipsHoldReply = true;
      if (task.status === "missed" && rowFor(task).missedAt !== null) task.missedAt = rowFor(task).missedAt || new Date().toISOString();
      // Stopped for attention today (as the workflow now records it), unless a row says otherwise.
      if (task.status === "needs_attention" && rowFor(task).attentionAt !== null) task.attentionAt = rowFor(task).attentionAt || new Date().toISOString();
    }
    fs.writeFileSync(stateFile, JSON.stringify(stored));
    const control = registerWechatWorkflowIpc({ ...options, getMainWindow: () => mainWindow,
      rendererPath: __filename, preloadPath: __filename,
      electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, BrowserWindow: ProgressWindow,
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) } } });
    const event = { sender: mainWindow.webContents };
    return { control, windows, skippedCalls, skippedSelections, controlEvents, rootDir, options,
      replyPauseCalls: () => replyPauseCalls, rows: control.status().tasks,
      invoke: (name, payload) => handlers.get(`wechat-workflow:${name}`)(event, payload),
      mainHideCount: () => mainHideCount,
      mainShowCount: () => mainShowCount,
      close: async () => { await control.dispose(); fs.rmSync(rootDir, { recursive: true, force: true }); } };
  }

  for (const retry of [false, true]) {
    let loaded;
    const loading = new Promise((resolve) => { loaded = resolve; });
    const delayed = await fixture([{ title: "loading", status: retry ? "needs_attention" : "pending", retryable: retry }], { loading });
    try {
      const starting = delayed.invoke(retry ? "retry-task" : "start", { id: delayed.rows[0].id, andStart: true, clickToken: click() });
      await new Promise(setImmediate);
      assert.equal(delayed.windows.length, 1);
      await delayed.invoke("pause");
      loaded();
      assert.equal((await starting).started, false, "a slow start cannot override a later pause");
      assert.equal(delayed.control.status().enabled, false);
      assert.equal(delayed.mainHideCount(), 0);
      assert.equal((await delayed.invoke("start", { clickToken: click() })).state.enabled, true, "explicit resume still works");
    } finally { loaded(); await delayed.close(); }
  }

  let test = await fixture([{ title: "single", status: "needs_attention", retryable: true }]);
  try {
    const id = test.rows[0].id;
    const result = await test.invoke("retry-task", { id, andStart: true, clickToken: click() });
    assert.equal(result.ok, true);
    assert.equal(result.state.enabled, true);
    assert.equal(result.state.tasks[0].status, "pending");
    const persisted = JSON.parse(fs.readFileSync(path.join(test.rootDir, "wechat_workflow", "state.json"), "utf8"));
    assert.equal(persisted.tasks[0].status, "pending", "retryTask must persist before continuing");
    assert.equal(test.windows[0].visible, true);
    assert.equal(test.mainHideCount(), 1);
    assert.equal(test.controlEvents.filter((entry) => entry.name === "task.retry_requested").at(-1)?.details.and_start_requested, true);
  } finally { await test.close(); }

  test = await fixture([{ title: "log-fails", status: "needs_attention", retryable: true }]);
  try {
    test.options.logger.event = () => { throw new Error("logger_down"); };
    assert.equal((await test.invoke("retry-task", { id: test.rows[0].id, andStart: true, clickToken: click() })).ok, true);
    let prevented = false;
    test.windows[0].emit("close", { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(test.mainShowCount(), 1, "a floating-window log failure must still return to the main window");
  } finally { await test.close(); }

  // Another account's stopped touch never holds this account's reception.
  test = await fixture([{ title: "old-attention", status: "needs_attention", retryable: true, accountName: "other-acct" }], { reply: true });
  try {
    await test.control.start(); await test.control.tick();
    assert.equal(test.control.status().phase, "listening", "a touch stopped on another account never switches off reception");
  } finally { await test.close(); }
  // 2026-11-18 (user): reply starts only after every touch is really done. On another computer a touch
  // that could not reach people finished by skipping them and reply started at once. These now hold:
  // a touch that missed its date and one finished with people who can still be retried — until the
  // customer retries them or says 「这些人不再重试」.
  for (const [label, row] of [["that missed its date", { status: "missed" }],
    ["finished with people who can be retried", { status: "completed", skipped: true }]]) {
    test = await fixture([{ title: "unfinished", retryable: true, ...row }], { reply: true });
    try {
      await assert.rejects(test.control.start(), /触达任务还没完成/u, `a touch ${label} holds reply`);
      assert.notEqual(test.control.status().phase, "listening");
    } finally { await test.close(); }
  }
  // Upgrade safety (review 2026-11-18): tasks from before these rules never switch reception off after an
  // update — a stop without attentionAt, a miss without missedAt, a finish before the rule — and a stopped
  // task without an account (it can be neither retried nor resolved) never holds reply.
  for (const [label, row] of [["stopped before the attentionAt rule", { status: "needs_attention", attentionAt: null }],
    ["missed before the missedAt rule", { status: "missed", missedAt: null }],
    ["finished with skips by an older version (no skipsHoldReply), whatever its date", { status: "completed", skipped: true, legacy: true }],
    ["stopped without an account", { status: "needs_attention", accountName: "" }]]) {
    test = await fixture([{ title: "old", retryable: true, ...row }], { reply: true });
    try {
      await test.control.start(); await test.control.tick();
      assert.equal(test.control.status().phase, "listening", `a touch ${label} never switches off reception`);
    } finally { await test.close(); }
  }
  test = await fixture([{ title: "settle", status: "completed", retryable: true, skipped: true }], { reply: true });
  try {
    assert.equal((await test.invoke("settle-skipped", { id: test.rows[0].id, clickToken: click() })).ok, true);
    await test.control.start(); await test.control.tick();
    assert.equal(test.control.status().phase, "listening", "after 「这些人不再重试」 reply may start");
    assert.ok(test.control.status().tasks[0].skippedSettledAt);
    assert.equal(test.controlEvents.some((entry) => entry.code === "touch_skipped_settled"), true);
  } finally { await test.close(); }
  // Settling while another touch still needs handling is saved and says why the program waits (review).
  test = await fixture([{ title: "settle-a", status: "completed", retryable: true, skipped: true },
    { title: "still-stopped", status: "needs_attention", retryable: true }], { reply: true });
  try {
    const settled = await test.invoke("settle-skipped", { id: test.rows.find((row) => row.title === "settle-a").id, clickToken: click() });
    assert.equal(settled.ok, true);
    assert.equal(settled.started, false);
    assert.match(settled.notice, /触达任务还没完成/u);
    assert.ok(test.control.status().tasks.find((row) => row.title === "settle-a").skippedSettledAt);
  } finally { await test.close(); }
  test = await fixture([{ title: "clean", status: "completed", retryable: true }], { reply: true });
  try {
    await test.control.start(); await test.control.tick();
    assert.equal(test.control.status().phase, "listening", "a touch finished with nobody to retry lets reply start");
  } finally { await test.close(); }
  // Not a day limit: a touch that stopped yesterday and was not dealt with still holds reply.
  test = await fixture([{ title: "yesterday", status: "needs_attention", retryable: true, attentionAt: new Date(Date.now() - 36 * 3600_000).toISOString() }], { reply: true });
  try {
    await assert.rejects(test.control.start(), /触达任务还没完成/u, "a touch stopped yesterday still holds reply until it is dealt with");
  } finally { await test.close(); }

  test = await fixture([{ title: "listen", status: "needs_attention", retryable: true }], { reply: true });
  try {
    // Touch first, reply after (user, 2026-11-14): a touch needing attention keeps reply from starting.
    await assert.rejects(test.control.start(), /触达任务还没完成/u);
    assert.notEqual(test.control.status().phase, "listening");
    const result = await test.invoke("retry-task", { id: test.rows[0].id, andStart: true, clickToken: click() });
    assert.equal(result.ok, true);
    assert.equal(result.state.enabled, true);
    assert.equal(result.state.tasks[0].status, "pending");
  } finally { await test.close(); }

  test = await fixture([{ title: "blocked", status: "needs_attention", retryable: true },
    { title: "finite", status: "pending" }]);
  try {
    await test.control.start();
    const result = await test.invoke("retry-task", { id: test.rows[0].id, andStart: true, clickToken: click() });
    assert.equal(result.ok, false);
    assert.match(result.error, /当前有限任务/);
    assert.equal(result.state.tasks[0].status, "needs_attention");
    const bulk = await test.invoke("retry-all-and-start", { clickToken: click() });
    assert.equal(bulk.ok, false);
    assert.match(bulk.error, /当前有限任务/);
  } finally { await test.close(); }

  test = await fixture([{ title: "skip", status: "completed", skipped: true }]);
  try {
    const result = await test.invoke("retry-skipped", { id: test.rows[0].id, andStart: true, clickToken: click() });
    assert.equal(result.ok, true);
    assert.equal(result.state.enabled, true);
    assert.equal(result.state.tasks[0].status, "pending");
  } finally { await test.close(); }

  test = await fixture([{ title: "skip-strict", status: "completed", skipped: true }]);
  try {
    const result = await test.invoke("retry-skipped", { id: test.rows[0].id, andStart: "true", clickToken: click() });
    assert.equal(result.ok, true);
    assert.equal(result.state.enabled, false, "only boolean true may start after a retry");
    assert.equal(test.windows.length, 0);
  } finally { await test.close(); }

  test = await fixture([{ title: "first", status: "needs_attention", retryable: true },
    { title: "both", status: "needs_attention", retryable: true, skipped: true },
    { title: "skip", status: "completed", skipped: true },
    { title: "unknown", status: "needs_attention", retryable: true, unknown: true }]);
  try {
    assert.match((await test.invoke("retry-all-and-start", { clickToken: "invalid" })).error, /请在程序中点击/);
    const token = click();
    const result = await test.invoke("retry-all-and-start", { clickToken: token });
    assert.equal(result.ok, true);
    assert.equal(result.taskCount, 3);
    assert.equal(result.contactCount, 3);
    assert.deepEqual(test.skippedCalls, ["both", "skip"], "a task eligible in both ways is requeued only once");
    assert.deepEqual(test.skippedSelections, [undefined, undefined], "retryAll lets the executor exclude unsafe skipped rows");
    const retryAllEvent = test.controlEvents.filter((entry) => entry.name === "task.retry_all_requested").at(-1);
    assert.deepEqual(retryAllEvent.details, { task_count: 3, contact_count: 3, excluded_count: 0, failed_task_count: 0, and_start_requested: true });
    assert.equal(retryAllEvent.code, "retry_all_requested");
    assert.equal(result.state.enabled, true);
    assert.deepEqual(result.state.tasks.map((task) => task.status), ["pending", "pending", "pending", "needs_attention"]);
    assert.equal(result.state.tasks[3].unknownResolution.required, true);
    assert.match((await test.invoke("retry-all-and-start", { clickToken: token })).error, /请在程序中点击/,
      "a consumed bulk-retry click token must not be replayed");
  } finally { await test.close(); }

  test = await fixture([{ title: "safe", status: "needs_attention", retryable: true },
    { title: "failed-skip", status: "completed", skipped: true, skipFails: true },
    { title: "wrong-account", status: "needs_attention", retryable: true, accountName: "another-account" },
    { title: "wrong-account-completed", status: "completed", skipped: true, accountName: "another-account" },
    { title: "cancelled", status: "cancelled", skipped: true }]);
  try {
    const result = await test.invoke("retry-all-and-start", { clickToken: click() });
    assert.equal(result.ok, true);
    assert.equal(result.taskCount, 1);
    assert.equal(result.contactCount, 1);
    assert.equal(result.failedTaskCount, 1, "one failed candidate does not stop the other items");
    // A task that could not be re-added is counted as a task, never as one excluded contact.
    assert.equal(result.excludedCount, 0);
    assert.deepEqual(result.state.tasks.map((task) => task.status), ["pending", "completed", "needs_attention", "completed", "cancelled"]);
  } finally { await test.close(); }

  test = await fixture([{ title: "unsafe", status: "needs_attention", retryable: false }]);
  try {
    const id = test.rows[0].id;
    assert.equal((await test.invoke("retry-all-and-start", { clickToken: click() })).ok, false);
    assert.equal((await test.invoke("retry-task", { id, andStart: true, clickToken: click() })).ok, false);
    assert.equal((await test.invoke("retry-task", { id, andStart: true, clickToken: "invalid" })).ok, false);
    assert.equal(test.control.status().tasks[0].status, "needs_attention");
    assert.equal(test.control.status().enabled, false);
    assert.equal(test.windows.length, 0);
  } finally { await test.close(); }

  test = await fixture([{ title: "failed-skip", status: "completed", skipped: true, skipFails: true }], { reply: true });
  try {
    let replyResumes = 0;
    test.options.reply.resumeWorkflow = () => { replyResumes += 1; };
    await test.control.settleSkipped(test.rows[0].id); // 2026-11-18: reply waits until the skips are settled
    await test.control.start(); await test.control.tick();
    assert.equal(test.control.status().phase, "listening");
    const resumesBefore = replyResumes;
    await assert.rejects(test.control.retryAll(true), /没有可重新加入/);
    assert.equal(test.control.status().enabled, true, "a failed bulk retry must restore reception");
    assert.equal(test.control.status().phase, "listening");
    assert.equal(replyResumes, resumesBefore + 1, "reception recovery must resume the reply executor");
    assert.equal(test.controlEvents.some((entry) => entry.name === "task.retry_all_requested"), false,
      "a failed bulk retry must not report success");
  } finally { await test.close(); }

  test = await fixture([{ title: "no-skip", status: "completed", skipFails: true }], { reply: true });
  try {
    await test.control.start(); await test.control.tick();
    assert.equal(test.control.status().phase, "listening");
    await assert.rejects(test.control.retrySkipped(test.rows[0].id), /没有可重试/);
    assert.equal(test.control.status().enabled, true, "an ineligible skipped retry must restore reception");
    assert.equal(test.control.status().phase, "listening");
  } finally { await test.close(); }

  const realRename = fs.renameSync;
  const failStateWrite = (rootDir) => {
    const stateFile = path.join(rootDir, "wechat_workflow", "state.json");
    fs.renameSync = (from, to) => {
      if (to === stateFile) { const failure = new Error("ENOSPC retry state"); failure.code = "ENOSPC"; throw failure; }
      return realRename(from, to);
    };
  };
  for (const [kind, row] of [
    ["retryAll", { title: "pending-after-error", status: "needs_attention", retryable: true }],
    ["retrySkipped", { title: "skipped-after-error", status: "completed", skipped: true }]
  ]) {
    test = await fixture([row], { reply: true });
    let touchSends = 0, replyResumes = 0;
    try {
      test.options.executors.touch.runWorkflowStep = async () => { touchSends += 1; return { status: "completed" }; };
      test.options.reply.resumeWorkflow = () => { replyResumes += 1; };
      if (kind === "retryAll") {
        // Touch first (user, 2026-11-14): a touch needing attention never lets reception start.
        await assert.rejects(test.control.start(), /触达任务还没完成/u);
      } else {
        await test.control.settleSkipped(test.rows[0].id); // 2026-11-18: reply waits until the skips are settled
        await test.control.start(); await test.control.tick();
        assert.equal(test.control.status().phase, "listening");
      }
      const resumesBefore = replyResumes;
      failStateWrite(test.rootDir);
      try {
        await assert.rejects(kind === "retryAll" ? test.control.retryAll(false) : test.control.retrySkipped(test.rows[0].id),
          /ENOSPC retry state/);
      } finally { fs.renameSync = realRename; }
      assert.equal(test.control.status().tasks[0].status, "pending", `${kind} changed the in-memory queue before persistence failed`);
      assert.equal(test.control.status().enabled, false, `${kind} failure must leave the workflow paused`);
      assert.equal(test.control.status().phase, "paused");
      assert.equal(replyResumes, resumesBefore, `${kind} failure must not resume reception`);
      await test.control.tick();
      assert.equal(touchSends, 0, `${kind} failure must not send a finite touch`);
    } finally { fs.renameSync = realRename; await test.close(); }
  }

  const unknownRows = [
    { title: "failed-skip", status: "completed", skipped: true, skipFails: true },
    { title: "unknown", status: "needs_attention", unknown: true }
  ];
  test = await fixture(unknownRows, { reply: true });
  let releaseRetryPause, retryingUnknown, resolvingUnknown, originalRetryPause;
  try {
    let touchSends = 0, replyResumes = 0;
    test.options.executors.touch.runWorkflowStep = async () => { touchSends += 1; return { status: "completed" }; };
    test.options.executors.touch.resolveUnknownWorkflowTask = (_task, resolution, resolutionId) => {
      unknownRows[1].unknown = false;
      return { resolution, resolutionId, completed: false, progress: { done: 0, total: 1 } };
    };
    test.options.reply.resumeWorkflow = () => { replyResumes += 1; };
    // Touch first, reply after (user, 2026-11-14): with a touch needing attention, reception never
    // started, so there is no listening run for a retry to race with.
    await assert.rejects(test.control.start(), /触达任务还没完成/u);
    const resumesBefore = replyResumes;
    const unknownId = test.rows.find((row) => row.title === "unknown").id;
    resolvingUnknown = test.control.resolveTouchUnknown(unknownId, "not_sent");
    assert.equal((await resolvingUnknown).ok, true);
    assert.equal(test.control.status().enabled, false, "resolving an unknown result keeps the workflow paused");
    assert.equal(replyResumes, resumesBefore, "and does not resume reception");
    await test.control.tick();
    assert.equal(touchSends, 0, "resolving an unknown result must not send without a new start");
  } finally {
    releaseRetryPause?.();
    await Promise.allSettled([retryingUnknown, resolvingUnknown].filter(Boolean));
    if (originalRetryPause) test.options.reply.pauseWorkflow = originalRetryPause;
    await test.close();
  }

  test = await fixture([{ title: "paused-before-retry", status: "completed", skipped: true, skipFails: true, settled: true }], { reply: true });
  try {
    let replyResumes = 0;
    test.options.reply.resumeWorkflow = () => { replyResumes += 1; };
    await test.control.start(); await test.control.tick(); await test.control.pause();
    const resumesBefore = replyResumes;
    await assert.rejects(test.control.retryAll(false), /没有可重新加入/);
    assert.equal(test.control.status().enabled, false, "a retry started after user pause must stay paused");
    assert.equal(test.control.status().phase, "paused");
    assert.equal(replyResumes, resumesBefore);
  } finally { await test.close(); }

  test = await fixture([{ title: "paused-during-retry", status: "completed", skipped: true, skipFails: true, settled: true }], { reply: true });
  let releaseUserPause, retryingDuringPause, userPause, originalUserPause;
  try {
    let replyResumes = 0, enteredPause;
    test.options.reply.resumeWorkflow = () => { replyResumes += 1; };
    await test.control.start(); await test.control.tick();
    const resumesBefore = replyResumes;
    const entered = new Promise((resolve) => { enteredPause = resolve; });
    const pauseGate = new Promise((resolve) => { releaseUserPause = resolve; });
    originalUserPause = test.options.reply.pauseWorkflow;
    test.options.reply.pauseWorkflow = async () => {
      enteredPause();
      await pauseGate;
    };
    retryingDuringPause = test.control.retryAll(false);
    await entered;
    userPause = test.control.pause();
    releaseUserPause(); releaseUserPause = null;
    await assert.rejects(retryingDuringPause, /没有可重新加入/);
    await userPause;
    assert.equal(test.control.status().enabled, false, "a later user pause must take priority over retry recovery");
    assert.equal(test.control.status().phase, "paused");
    assert.equal(replyResumes, resumesBefore);
  } finally {
    releaseUserPause?.();
    await Promise.allSettled([retryingDuringPause, userPause].filter(Boolean));
    if (originalUserPause) test.options.reply.pauseWorkflow = originalUserPause;
    await test.close();
  }

  const eligibilityRows = [{ title: "became-ineligible", status: "needs_attention", retryable: true }];
  test = await fixture(eligibilityRows, { reply: true });
  try {
    // Touch first (user, 2026-11-14): reception does not start while this touch needs attention.
    await assert.rejects(test.control.start(), /触达任务还没完成/u);
    const pauses = test.replyPauseCalls();
    eligibilityRows[0].retryable = false;
    assert.equal((await test.invoke("retry-task", { id: test.rows[0].id, andStart: true, clickToken: click() })).ok, false);
    assert.equal((await test.invoke("retry-all-and-start", { clickToken: click() })).ok, false);
    assert.equal(test.control.status().enabled, false, "a rejected retry starts nothing");
    assert.notEqual(test.control.status().phase, "listening");
    assert.equal(test.replyPauseCalls(), pauses);
  } finally { await test.close(); }

  test = await fixture([{ title: "serialized", status: "needs_attention", retryable: true }], { reply: true });
  let releaseRecipients, adding, retrying;
  try {
    let enteredRecipients;
    const entered = new Promise((resolve) => { enteredRecipients = resolve; });
    test.options.reply.prepareWorkflowRecipients = async (ids) => {
      enteredRecipients();
      await new Promise((resolve) => { releaseRecipients = resolve; });
      return ids.map((id) => ({ id, name: id }));
    };
    adding = test.control.addRecipients(["held"]);
    await entered;
    let retrySettled = false;
    retrying = test.control.retryAll().then((result) => { retrySettled = true; return result; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(retrySettled, false, "retryAll must wait behind an earlier serialized edit");
    assert.equal(test.control.status().tasks[0].status, "needs_attention");
    releaseRecipients(); releaseRecipients = null;
    await adding;
    const retried = await retrying;
    assert.equal(retried.taskCount, 1);
    assert.equal(retried.state.phase, "paused");
    const saved = JSON.parse(fs.readFileSync(path.join(test.rootDir, "wechat_workflow", "state.json"), "utf8"));
    assert.equal(saved.tasks[0].status, "pending", "bulk retry must persist before returning");
    const restored = createWechatWorkflowController(test.options);
    assert.equal(restored.status().tasks[0].status, "pending", "bulk retry must survive restart");
    await restored.dispose();
  } finally {
    releaseRecipients?.();
    await Promise.allSettled([adding, retrying].filter(Boolean));
    await test.close();
  }

  // Touch first (user, 2026-11-14): a touch needing attention never lets reception start, so the
  // in-flight reply pause is set up with a finished touch that has a skipped contact.
  test = await fixture([{ title: "pausing", status: "completed", skipped: true, settled: true }], { reply: true });
  let releaseReply, ticking, pausing;
  try {
    let enteredReply;
    const entered = new Promise((resolve) => { enteredReply = resolve; });
    test.options.reply.runWorkflowStep = async () => {
      enteredReply();
      await new Promise((resolve) => { releaseReply = resolve; });
      return { handled: false };
    };
    await test.control.start();
    ticking = test.control.tick();
    await entered;
    pausing = test.control.pause();
    assert.equal(test.control.controlSnapshot().phase, "pausing");
    await assert.rejects(test.control.retryAll(), /请先暂停/);
    await assert.rejects(test.control.retryTask(test.rows[0].id), /请先暂停|不能直接重试/);
    assert.equal(test.control.status().tasks[0].status, "completed",
      "a retry during an in-flight pause must not mutate the task");
    releaseReply(); releaseReply = null;
    await ticking; await pausing;
  } finally {
    releaseReply?.();
    await Promise.allSettled([ticking, pausing].filter(Boolean));
    await test.close();
  }

  test = await fixture([{ title: "sync", status: "needs_attention", retryable: true }]);
  try {
    let completeSync;
    const syncing = test.control.runContactSync(() => new Promise((resolve) => { completeSync = resolve; }), () => ({}));
    for (let i = 0; i < 10 && !completeSync; i += 1) await Promise.resolve();
    assert.equal(typeof completeSync, "function");
    const result = await test.invoke("retry-task", { id: test.rows[0].id, andStart: true, clickToken: click() });
    assert.equal(result.ok, false);
    assert.match(result.error, /联系人正在同步/);
    assert.equal(result.state.tasks[0].status, "pending", "a failed start retains the requeued task");
    assert.equal(result.state.enabled, false);
    completeSync({ ok: true, state: { contact_count: 1 } });
    await syncing;
  } finally { await test.close(); }
}

async function checkFailedRetryRecoveryGuards() {
  const now = new Date(2026, 8, 27, 10).getTime();
  async function fixture(rows, autoSchedule = false) {
    const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-retry-guard-"));
    const state = { account: "acct", rows, touchSends: 0, replySteps: 0, replyResumes: 0, updates: [],
      replyResult: { handled: false }, pauseGate: null, pauseEntered: null, replyGate: null };
    const rowFor = (task) => rows.find((row) => row.title === task.title);
    const touch = {
      prepareWorkflowTask: (_id, input) => ({ contacts: input.contactIds.map((id) => ({ id })), script: input.script }),
      canRetryWorkflowTask: (task) => rowFor(task)?.retryable === true,
      describeUnknownWorkflowTask: (task) => rowFor(task)?.unknown ? { required: true } : null,
      resolveUnknownWorkflowTask: (task, resolution, resolutionId) => {
        const row = rowFor(task);
        row.unknown = false;
        return { resolution, resolutionId, completed: true, progress: { done: 1, total: 1 } };
      },
      describeSkippedWorkflowTask: (task) => ({ skipped_records: rowFor(task)?.skipped
        ? [{ contactId: `${task.title}-contact`, retryable: true }] : [] }),
      retrySkippedWorkflowTask: () => ({ ok: false, blocked_reason: "retry_skipped_empty", error: "none" }),
      runWorkflowStep: async () => { state.touchSends += 1; return { status: "completed" }; }
    };
    const reply = {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => {
        state.replySteps += 1;
        if (state.replyGate) await state.replyGate;
        return state.replyResult;
      },
      pauseWorkflow: async () => {
        state.pauseEntered?.();
        if (state.pauseGate) await state.pauseGate;
      },
      resumeWorkflow: () => { state.replyResumes += 1; }
    };
    const options = { rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"),
      momentsDir: path.join(rootDir, "moments"), autoSchedule: false, pollIntervalMs: 5,
      now: () => new Date(now), getAccount: () => state.account, onUpdate: (snapshot) => state.updates.push(snapshot),
      executors: { touch }, reply };
    const setup = createWechatWorkflowController(options);
    for (const row of rows) await setup.addTask({ type: "touch", title: row.title,
      payload: { contactIds: [`${row.title}-contact`], script: "test" } });
    await setup.addRecipients(["r"]);
    await setup.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
    await setup.dispose();
    const stateFile = path.join(rootDir, "wechat_workflow", "state.json");
    const stored = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    for (const task of stored.tasks) {
      const row = rowFor(task);
      task.status = row.status;
      if (row.status === "completed") task.progress = { done: 1, total: 1 };
      if (row.status === "needs_attention" && row.attentionAt !== null) task.attentionAt = row.attentionAt || new Date().toISOString();
      if (row.accountName) task.accountName = row.accountName;
      if (row.settled) task.skippedSettledAt = new Date().toISOString();
    }
    fs.writeFileSync(stateFile, JSON.stringify(stored));
    state.control = createWechatWorkflowController({ ...options, autoSchedule });
    state.id = (title) => state.control.status().tasks.find((task) => task.title === title).id;
    await state.control.start();
    await state.control.tick();
    return state;
  }

  function blockPause(state) {
    let release, entered;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    state.pauseGate = new Promise((resolve) => { release = resolve; });
    state.pauseEntered = entered;
    return { entered: enteredPromise, release: () => { state.pauseGate = null; state.pauseEntered = null; release(); } };
  }

  async function failedRetryDuring(state, mutate) {
    const gate = blockPause(state);
    let retrying;
    try {
      retrying = state.control.retryAll(false);
      await gate.entered;
      await mutate(state);
      gate.release();
      await assert.rejects(retrying, /没有可重新加入/);
    } finally {
      gate.release();
      if (retrying) await Promise.allSettled([retrying]);
    }
  }

  const skipFail = () => ({ title: "skip-fail", status: "completed", skipped: true, settled: true });
  for (const [name, row, mutate] of [
    // Touch first (user, 2026-11-14): a touch needing attention on this account keeps reception from
    // starting, so these plan changes race a retry on a task of another account while listening. An
    // unknown touch result can only be resolved on its own account, where reception never starts now
    // (checkRetryAndContinueIpc covers that it stays paused and sends nothing).
    ["cancel", { title: "attention", status: "needs_attention", accountName: "other-acct" },
      (state) => state.control.cancelTask(state.id("attention"))],
    ["delete", { title: "attention", status: "needs_attention", accountName: "other-acct" },
      (state) => state.control.deleteTasks([state.id("attention")], true)]
  ]) {
    const state = await fixture([skipFail(), row]);
    try {
      const resumes = state.replyResumes;
      await failedRetryDuring(state, mutate);
      assert.equal(state.control.status().enabled, false, `${name} changed the plan during retry`);
      assert.equal(state.control.status().phase, "paused");
      assert.equal(state.replyResumes, resumes);
      await state.control.tick();
      assert.equal(state.touchSends, 0);
    } finally { await state.control.dispose(); }
  }

  {
    const state = await fixture([skipFail()]);
    try {
      const resumes = state.replyResumes;
      await failedRetryDuring(state, async (current) => {
        for (const recipient of current.control.status().recipients) await current.control.removeRecipient(recipient.id);
        assert.equal(current.control.status().recipients.length, 0);
      });
      assert.equal(state.control.status().enabled, false, "removing the final recipient must not resume reception");
      assert.equal(state.control.status().phase, "paused");
      assert.equal(state.replyResumes, resumes, "a rejected reception recovery must not call resumeWorkflow");
    } finally { await state.control.dispose(); }
  }

  {
    const state = await fixture([skipFail()]);
    let releaseReply;
    try {
      state.replyResult = { handled: false, error: "reply failed", reasonCode: "reply_probe_error" };
      state.replyGate = new Promise((resolve) => { releaseReply = resolve; });
      const ticking = state.control.tick();
      await new Promise((resolve) => setImmediate(resolve));
      const resumes = state.replyResumes;
      const retrying = state.control.retryAll(false);
      releaseReply(); releaseReply = null; state.replyGate = null;
      await ticking;
      await assert.rejects(retrying, /没有可重新加入/);
      // A reply failure no longer stops reception: it keeps listening and retries after a short wait.
      assert.equal(state.control.status().enabled, true, "a reply failure keeps reception running");
      assert.equal(state.control.status().phase, "listening");
    } finally { releaseReply?.(); state.replyGate = null; await state.control.dispose(); }
  }

  {
    const state = await fixture([skipFail()]);
    const gate = blockPause(state);
    let retrying, disposing;
    try {
      retrying = state.control.retryAll(false);
      await gate.entered;
      disposing = state.control.dispose();
      gate.release();
      await disposing;
      await assert.rejects(retrying, /没有可重新加入/);
      assert.equal(state.control.controlSnapshot().enabled, false, "dispose during retry must prevent recovery");
    } finally {
      gate.release();
      await Promise.allSettled([retrying, disposing].filter(Boolean));
      await state.control.dispose();
    }
  }

  {
    const state = await fixture([skipFail(), { title: "other", status: "pending", accountName: "acct2" }]);
    try {
      const resumes = state.replyResumes;
      const updates = state.updates.length;
      await assert.rejects(state.control.retryAll(false), /没有可重新加入/);
      assert.equal(state.control.status().phase, "listening", "another account's pending task must not block reception");
      assert.equal(state.control.status().enabled, true);
      assert.equal(state.replyResumes, resumes + 1);
      assert.ok(state.updates.length > updates, "recovery must notify status subscribers");
      assert.equal(state.updates.at(-1).phase, "listening");
      assert.equal(state.updates.at(-1).enabled, true);
      assert.equal(state.touchSends, 0);
    } finally { await state.control.dispose(); }
  }

  {
    const state = await fixture([skipFail()]);
    const gate = blockPause(state);
    let retrying;
    try {
      retrying = state.control.retryAll(false);
      await gate.entered;
      const resumes = state.replyResumes;
      assert.equal((await state.control.start()).ok, true);
      assert.equal(state.replyResumes, resumes + 1, "user start must resume reception once");
      gate.release();
      await assert.rejects(retrying, /请先暂停/);
      assert.equal(state.replyResumes, resumes + 1, "failed retry must not resume an already started workflow again");
    } finally {
      gate.release();
      if (retrying) await Promise.allSettled([retrying]);
      await state.control.dispose();
    }
  }

  {
    const state = await fixture([skipFail(), { title: "other", status: "pending", accountName: "acct2" }]);
    try {
      const resumes = state.replyResumes;
      await failedRetryDuring(state, (current) => { current.account = "acct2"; });
      assert.equal(state.control.status().enabled, false, "switching to an account with pending work must stay paused");
      assert.equal(state.control.status().phase, "paused");
      assert.equal(state.replyResumes, resumes);
      await state.control.tick();
      assert.equal(state.touchSends, 0, "account switching must not start finite touch work");
    } finally { await state.control.dispose(); }
  }

  {
    const state = await fixture([skipFail()], true);
    try {
      await assert.rejects(state.control.retryAll(false), /没有可重新加入/);
      assert.equal(state.control.status().phase, "listening");
      const steps = state.replySteps;
      for (let attempt = 0; attempt < 50 && state.replySteps === steps; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(state.replySteps > steps, "recovered reception must schedule another poll");
      assert.equal(state.touchSends, 0);
    } finally { await state.control.dispose(); }
  }
}

async function checkPresendDiagnosticLevels() {
  const cases = [
    { name: "disabled-stop", reason: "batch_authorization_missing", disable: true, expected: "warn" },
    { name: "active-stop", reason: "batch_authorization_missing", expected: "error" },
    { name: "unknown-attempt", reason: "message_snapshot_unavailable", attempted: null, expected: "error" },
    { name: "clicked", reason: "message_snapshot_unavailable", transition: "clicked", expected: "error" },
    { name: "unknown-transition", reason: "message_snapshot_unavailable", transition: "outcome_unknown", expected: "error" }
  ];
  for (const test of cases) {
    const root = trackedMkdtemp(path.join(os.tmpdir(), `xiaoxi-send-level-${test.name}-`));
    let enabled = true;
    const levels = [];
    const unsubscribe = require("./diagnostics.cjs").configureDiagnostics({ rootDir: root }).subscribe((entry) => {
      if (entry.event === "workflow_contact_send.failed") levels.push(entry.level);
    });
    try {
      const contact = { id: "customer-1", name: "客户一", wechatId: "wxid_customer_1", wechatAccountId: "test-account" };
      const workflow = createTouchWorkflow({ dataDir: root, readContacts: () => [contact],
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        passport: { bindTrace() {}, recordEvent() {}, recordFailure() {}, writeRunBill() {} },
        execute: async (part) => {
          if (test.transition) part.onTransition(test.transition);
          if (test.disable) enabled = false;
          return { ok: false, send_attempted: test.attempted === null ? null : false, blocked_reason: test.reason };
        } });
      const record = { id: `send-level-${test.name}`, payload: workflow.prepareWorkflowTask({ script: "您好", contactIds: [contact.id] }) };
      await workflow.runWorkflowStep(record, { isEnabled: () => enabled });
      assert.deepEqual(levels, [test.expected], `${test.name}: diagnostic level follows the actual branch`);
    } finally { unsubscribe(); fs.rmSync(root, { recursive: true, force: true }); }
  }
}

async function checkWorkflowDiagnostics() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-diagnostics-"));
  const events = [];
  const logger = {
    event: (_module, name, details, metadata) => { assert.equal(metadata.trace, true); events.push({ name, ...details }); },
    begin: (_module, name, details, metadata) => {
      assert.equal(metadata.trace, true, "workflow operation traces must opt into info retention");
      events.push({ name: `${name}.started`, ...details });
      return { end: (result) => events.push({ name: `${name}.ended`, ...result }),
        fail: () => events.push({ name: `${name}.exception` }) };
    }
  };
  let replyResult = { handled: false };
  let throwReply = false;
  const control = createWechatWorkflowController({
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    logger, autoSchedule: false, getAccount: () => "private-account",
    reply: {
      prepareWorkflowRecipients: async () => [{ id: "private-customer", name: "private-name" }],
      runWorkflowStep: async () => { if (throwReply) throw new Error("injected failure"); return replyResult; }
    },
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "private-customer" }], script: "private-script" }),
      runWorkflowStep: async () => ({ status: "needs_attention", error: "无法确认发送结果 private-message",
        progress: { done: 0, total: 1, polishFallback: 1, stage: "private-stage", skipReason: "private-reason", receipt: "private-receipt" } })
    } }
  });
  await assert.rejects(control.start(), /没有待执行任务/);
  assert.equal(events.at(-1).reason, "no_pending_work");
  await control.addRecipients(["private-customer"]);
  await control.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await control.start();
  const beforeIdle = events.length;
  await control.tick(); await control.tick();
  assert.equal(events.length, beforeIdle + 1, "automatic reply activation is recorded once while later empty polling stays quiet");
  assert.equal(events.at(-1).name, "reply.activated");
  throwReply = true;
  await assert.rejects(control.tick(), /injected failure/);
  assert.equal(events.at(-1).stage, "reply_step");
  throwReply = false;
  const phaseBeforePause = control.controlSnapshot().phase;
  await control.pause();
  assert.equal(events.find((event) => event.name === "pause.started")?.trigger_code, "user");
  assert.equal(events.find((event) => event.name === "pause.started")?.previous_phase, phaseBeforePause);
  assert.ok(events.some((event) => event.name === "pause.ended" && event.stage === "paused"));
  replyResult = { handled: false, status: "needs_attention", error: "所选联系人没有可唯一识别的会话名称" };
  await control.addTask({ type: "touch", payload: {} });
  await control.start(); await control.tick();
  // Touch first, reply after (user, 2026-11-14): a touch that stopped for attention ends the run
  // instead of handing over to automatic reply (other finite tasks are still skipped and the run goes on).
  assert.equal(control.status().enabled, false, "a touch needing attention stops the run rather than replying");
  assert.equal(events.filter((event) => event.name === "start.started").at(-1)?.previous_phase, "paused");
  await control.pause();
  assert.equal(events.some((event) => event.name === "reply.result" && event.reason === "contact_identity_ambiguous"), false,
    "automatic reply must not run before a due finite task");
  assert(events.some((event) => event.name === "task_step.ended" && event.stage === "task_result" && event.reason === "task_needs_attention"));
  assert.equal(/private-customer|private-name|private-script|private-account/.test(JSON.stringify(events)), false, "diagnostics must not receive customer payloads");
  const coordination = fs.readFileSync(path.join(rootDir, "wechat_workflow", "state.json"), "utf8");
  assert.doesNotMatch(coordination, /private-name|private-script|private-customer|private-receipt|private-message|private-stage|private-reason/);
  assert.deepEqual(JSON.parse(coordination).tasks.at(-1).progress, { done: 0, total: 1, polishFallback: 1 });
  await control.dispose();
  const stateFile = path.join(rootDir, "wechat_workflow", "state.json");
  const legacy = JSON.parse(coordination);
  legacy.tasks.at(-1).progress.stage = "private-stage";
  legacy.tasks.at(-1).error = "private-message";
  fs.writeFileSync(stateFile, JSON.stringify(legacy));
  const restored = createWechatWorkflowController({ rootDir, activeTouchDir: path.join(rootDir, "touch"),
    momentsDir: path.join(rootDir, "moments"), autoReplyDir: path.join(rootDir, "reply"), autoSchedule: false });
  assert.doesNotMatch(fs.readFileSync(stateFile, "utf8"), /private-stage|private-message/);
  const migrated = JSON.parse(fs.readFileSync(path.join(rootDir, "touch", "planned_tasks", legacy.tasks.at(-1).id + ".error.json"), "utf8"));
  assert.equal(migrated.message, "private-message");
  await restored.dispose();
  assert.ok(events.some((event) => event.name === "control.disposed" && event.trigger_code === "app_quit" && event.previous_phase === "paused"));
}

async function checkInProgressTouchEdit() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-edit-"));
  let updateInput;
  let calls = 0;
  const control = createWechatWorkflowController({
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "edit-account",
    executors: { touch: {
      prepareWorkflowTask: (_id, payload) => ({ ...payload, contacts: [{ id: "a", name: "a" }, { id: "b", name: "b" }] }),
      updateWorkflowTask: async (_id, payload) => { updateInput = payload; return { ...payload, contacts: [{ id: "a", name: "a" }, { id: "b", name: "b" }] }; },
      hasStartedWorkflowTask: () => calls > 0,
      runWorkflowStep: async () => { calls += 1; return { status: calls === 1 ? "pending" : "completed", progress: { done: calls === 1 ? 0 : 2, total: 2 } }; }
    } }
  });
  const added = await control.addTask({ type: "touch", payload: { contactIds: ["a", "b"], script: "旧话术", link: "https://example.com/legacy" } });
  await control.updateTask({ id: added.task.id, type: "touch", title: "改名称", payload: {} });
  const renamed = await control.getTask(added.task.id);
  assert.equal(renamed.task.payload.script, "旧话术", "renaming an unstarted task keeps the body");
  assert.equal(renamed.task.payload.link, "https://example.com/legacy", "the removed URL input must not erase an existing URL when renaming");
  await control.start();
  await control.tick();
  await control.pause();
  assert.equal((await control.getTask(added.task.id)).task.startedTouch, true, "the editor must lock the audience once a receipt exists even at zero completed contacts");
  await assert.rejects(control.updateTask({ id: added.task.id, type: "touch", payload: { contactIds: ["b"], script: "新话术" } }), /不能修改联系人范围/);
  const edited = await control.updateTask({ id: added.task.id, type: "touch", payload: { contactIds: ["a", "b"], script: "新话术", imageIds: ["b".repeat(64)] } });
  assert.equal(edited.ok, true, "a paused touch task can edit after partial progress");
  assert.equal(edited.task.progress.done, 0, "a bound task is routed through the edit path even before aggregate progress advances");
  assert.equal(updateInput.script, "新话术");
  assert.deepEqual(updateInput.imageIds, ["b".repeat(64)]);
  assert.equal(updateInput.link, "https://example.com/legacy", "editing text and images keeps the hidden historical URL");
  assert.equal(edited.task.title, "改名称", "an omitted title must retain the saved task name");
  await control.updateTask({ id: added.task.id, type: "touch", title: "再次改名称", payload: {} });
  assert.equal(updateInput.script, "新话术", "a second name-only edit retains the updated text");
  assert.deepEqual(updateInput.imageIds, ["b".repeat(64)]);
  assert.equal(updateInput.link, "https://example.com/legacy");
  await control.dispose();
}

async function checkUnknownTouchResolution() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-unknown-resolution-"));
  let runCalls = 0;
  let resolutionCalls = 0;
  const control = createWechatWorkflowController({
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "resolution-account",
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "a", name: "甲" }], script: "test" }),
      runWorkflowStep: async () => {
        runCalls += 1;
        return runCalls === 1
          ? { status: "needs_attention", error: "无法确认发送结果", progress: { done: 0, total: 1 } }
          : { status: "completed", progress: { done: 1, total: 1 } };
      },
      describeUnknownWorkflowTask: () => ({ required: true, contactLabel: "甲", partKind: "image" }),
      resolveUnknownWorkflowTask: (_task, resolution, resolutionId) => {
        resolutionCalls += 1;
        assert.equal(resolution, "not_sent");
        return { resolution, resolutionId, completed: false, progress: { done: 0, total: 1 }, partKind: "image", identityRotated: true };
      }
    } }
  });
  await control.setReplyEnabled(false);
  const added = await control.addTask({ type: "touch", payload: { contactIds: ["a"], script: "test" } });
  await control.start(); await control.tick();
  assert.equal(control.status().tasks[0].unknownResolution.partKind, "image");
  await control.resolveTouchUnknown(added.task.id, "not_sent");
  assert.equal(resolutionCalls, 1);
  assert.equal(runCalls, 1, "manual resolution must not invoke the task executor");
  assert.equal(control.status().tasks[0].status, "pending");
  assert.equal(control.status().enabled, false, "manual resolution must require another explicit start");
  await control.start(); await control.tick();
  assert.equal(runCalls, 2, "only a later explicit start may resume the task");
  await control.dispose();
}

async function checkUnknownTouchResolutionRecovery() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-unknown-recovery-"));
  let durableResolution = null;
  let runCalls = 0;
  const events = [];
  const touch = {
    prepareWorkflowTask: () => ({ contacts: [{ id: "private-contact", name: "private-name" }], script: "private-script" }),
    runWorkflowStep: async () => {
      runCalls += 1;
      return { status: "needs_attention", error: "无法确认发送结果", progress: { done: 0, total: 1 } };
    },
    describeUnknownWorkflowTask: () => durableResolution
      ? { required: false, reconciliation: durableResolution }
      : { required: true, contactLabel: "private-name", partKind: "text" },
    resolveUnknownWorkflowTask: (_task, resolution, resolutionId) => {
      durableResolution = { resolution, resolutionId, completed: true, progress: { done: 1, total: 1 }, partKind: "text", identityRotated: false };
      return durableResolution;
    }
  };
  const options = {
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "private-account", executors: { touch },
    logger: { event: (_module, name, details) => events.push({ name, ...details }) }
  };
  let control = createWechatWorkflowController(options);
  await control.setReplyEnabled(false);
  const added = await control.addTask({ type: "touch", payload: { contactIds: ["private-contact"], script: "private-script" } });
  await control.start(); await control.tick();
  durableResolution = touch.resolveUnknownWorkflowTask(added.task, "sent", require("node:crypto").randomUUID());
  await control.dispose();

  control = createWechatWorkflowController(options);
  const recovered = control.status().tasks[0];
  assert.equal(recovered.status, "completed", "restart must reconcile an inner resolution saved before the outer workflow state");
  assert.deepEqual(recovered.progress, { done: 1, total: 1 }, "last-contact reconciliation must retain completed progress");
  assert.equal(runCalls, 1, "reconciliation must not execute the sender");
  const resolutionEvent = events.find((entry) => entry.name === "touch.unknown_resolved");
  assert.deepEqual({ resolution: resolutionEvent?.resolution, part_kind: resolutionEvent?.part_kind, done: resolutionEvent?.done,
    total: resolutionEvent?.total, identity_rotated: resolutionEvent?.identity_rotated },
  { resolution: "sent", part_kind: "text", done: 1, total: 1, identity_rotated: false });
  assert.equal(/private-contact|private-name|private-script|private-account/.test(JSON.stringify(resolutionEvent)), false,
    "manual-resolution diagnostics must not contain contact identity or message text");
  await control.dispose();
}

async function checkUnknownReasonQualityCounter() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-unknown-quality-"));
  let calls = 0;
  const controlEvents = [];
  const options = {
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    appVersion: "9.8.7", buildId: "quality-test", buildCommit: "abcdef1234567890",
    logger: { event: (_module, name, details) => controlEvents.push({ name, ...details }) },
    autoSchedule: false, getAccount: () => "quality-account",
    executors: { interact: {
      prepareWorkflowTask: (_id, payload) => ({ payload }),
      canRetryWorkflowTask: () => true,
      runWorkflowStep: async (task) => {
        calls += 1;
        return { status: "needs_attention", reasonCode: calls === 2 ? "new_reason_beta" : "new_reason_alpha",
          error: "unknown classified failure", progress: task.progress };
      }
    } }
  };
  let control = createWechatWorkflowController(options);
  const added = await control.addTask({ type: "interact", payload: { maxPosts: 1 } });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) {
      await control.retryTask(added.task.id, attempt === 2);
      const retryEvent = controlEvents.filter((entry) => entry.name === "task.retry_requested").at(-1);
      assert.equal(retryEvent.previous_status, "needs_attention");
      assert.equal(retryEvent.reason, attempt === 2 ? "new_reason_beta" : "new_reason_alpha");
      assert.equal(retryEvent.and_start_requested, attempt === 2);
    }
    await control.start(); await control.tick();
  }
  const summary = control.status().classificationQuality;
  assert.equal(summary.buildVersion, "9.8.7");
  assert.equal(summary.buildId, "quality-test");
  assert.equal(summary.buildCommit, "abcdef1234567890");
  assert.equal(summary.unknownPauseCount, 3);
  assert.deepEqual(summary.unknownReasonCodes, ["new_reason_alpha", "new_reason_beta"]);
  assert.equal(summary.status, "needs_review", "the build must be marked once one task reaches the threshold");
  assert.deepEqual(control.status().tasks[0].unknownReasonQuality,
    { byBuild: { "9.8.7|quality-test|abcdef1234567890": {
      pauseCount: 3, reasonCodes: ["new_reason_alpha", "new_reason_beta"], needsReview: true
    } } });
  await control.dispose();
  control = createWechatWorkflowController(options);
  assert.equal(control.status().classificationQuality.unknownPauseCount, 3, "the build counter must survive restart");
  assert.equal(control.status().classificationQuality.status, "needs_review");
  await control.dispose();
  control = createWechatWorkflowController({ ...options, buildId: "quality-next" });
  await control.retryTask(added.task.id);
  await control.start(); await control.tick();
  assert.equal(control.status().classificationQuality.unknownPauseCount, 1);
  assert.equal(control.status().classificationQuality.status, "ok", "an older build's task counter must not mark a new build");
  await control.dispose();
  const qualityFile = path.join(rootDir, "wechat_failure_classification_quality.json");
  fs.writeFileSync(qualityFile, "{broken", "utf8");
  control = createWechatWorkflowController({ ...options, buildId: "quality-corrupt" });
  assert.deepEqual(control.status().classificationQuality.unknownReasonCodes, ["classification_quality_ledger_unreadable"]);
  assert.equal(control.status().classificationQuality.status, "needs_review", "a damaged quality ledger must fail closed");
  assert.equal(fs.readFileSync(qualityFile, "utf8"), "{broken", "status reads must never overwrite a damaged ledger");
  await control.dispose();
}

async function checkRealReplyWorkflowRecovery() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-reply-workflow-recovery-"));
  const activeTouchDir = path.join(rootDir, "touch");
  fs.mkdirSync(activeTouchDir, { recursive: true });
  const contacts = [
    { id: "private-good", name: "private-unique", allowed: true, wechatAccountId: "wx-a", wechatId: "good" },
    { id: "private-bad", name: "private-duplicate", allowed: true, wechatAccountId: "wx-a", wechatId: "bad" },
    { id: "private-other", name: "private-duplicate", allowed: false, wechatAccountId: "wx-a", wechatId: "other" },
    { id: "private-account", name: "private-account", allowed: true, wechatAccountId: "wx-b", wechatId: "account" }
  ];
  fs.writeFileSync(path.join(activeTouchDir, "contacts.json"), JSON.stringify(contacts));
  let nowMs = new Date("2026-07-15T10:00:00+08:00").getTime();
  let scans = 0;
  let sends = 0;
  let failure = "AI_NETWORK_ERROR";
  let scanFailure = "";
  const candidate = { ok: true, conversation: "private-unique", message: "private-message", runtimeId: "private-turn",
    pid: 81, hWnd: "91", context: [{ role: "user", content: "private-message", key: "private-turn" }] };
  const queue = [candidate];
  const scanIncoming = () => { scans += 1; if (scanFailure) return { ok: false, reason: scanFailure };
    return queue.shift() || { ok: false, reason: "no_unread_message" }; };
  scanIncoming.requeue = (item) => { queue.unshift(item); return true; };
  const reply = createAutoReplyController({
    dataDir: path.join(rootDir, "reply"), activeTouchDir, now: () => new Date(nowMs),
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "reply" } }), update() {}, release() {} },
    expertStore: { read: () => ({ ready: true, expertRules: { text: "请礼貌回复" }, businessKnowledge: { text: "设备信息" } }) },
    deepSeekClient: { assertAvailable() {}, reply: async () => {
      if (failure) throw Object.assign(new Error("private-ai-error"), { code: failure });
      return { action: "answer", reply: "您好，可以继续了解。", reasonCode: "general_guidance" };
    } },
    primeIncoming: () => ({ ok: true, source: "session_prime", primed: true, latestRole: "assistant" }),
    scanIncoming, verifyIncoming: () => ({ ok: true }),
    send: async (input) => { if (await input.beforeDraft()) sends += 1; return { ok: true }; },
    sendHandoff: async () => ({ ok: true }), runStep: async () => ({ ok: true })
  });
  const events = [];
  const controller = createWechatWorkflowController({
    rootDir, activeTouchDir, autoReplyDir: path.join(rootDir, "reply"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, now: () => new Date(nowMs), getAccount: () => "wx-a",
    logger: { event: (_module, name, details, metadata) => events.push({ name, ...details, logCode: metadata?.code }) }, reply,
    executors: { touch: { prepareWorkflowTask: () => ({ contacts: [contacts[0], contacts[1]], script: "private-script" }),
      runWorkflowStep: async () => ({ status: "completed", progress: { done: 2, total: 2 } }) } }
  });
  try {
    const added = await controller.addTask({ type: "touch", payload: { contactIds: ["private-good", "private-bad"], script: "private-script" } });
    assert.equal(added.task.replyEnrollExcluded, 1);
    assert.equal(added.task.replyEnrollAmbiguous, 1);
    assert.deepEqual(controller.status().recipients.map((item) => item.id), ["private-good"]);
    assert.equal(events.find((event) => event.name === "reply.enroll_excluded")?.logCode, "workflow_recipient_ambiguous");
    const accountEvents = [];
    const accountController = createWechatWorkflowController({
      rootDir: path.join(rootDir, "account_enrollment"), activeTouchDir,
      autoReplyDir: path.join(rootDir, "account_enrollment", "reply"), momentsDir: path.join(rootDir, "account_enrollment", "moments"),
      autoSchedule: false, getAccount: () => "wx-a",
      logger: { event: (_module, name, details, metadata) => accountEvents.push({ name, code: metadata?.code }) },
      reply: { screenWorkflowRecipients: (items) => ({ accepted: [items[0]], excluded: [{ code: "workflow_account_changed" }] }) },
      executors: { touch: { prepareWorkflowTask: () => ({ contacts: [contacts[0], contacts[3]], script: "private-script" }) } }
    });
    await accountController.addTask({ type: "touch", payload: { contactIds: ["private-good", "private-account"], script: "private-script" } });
    assert.equal(accountEvents.find((event) => event.name === "reply.enroll_excluded")?.code, "workflow_account_changed",
      "enrollment diagnostics must use the actual exclusion cause");
    await accountController.dispose();
    await controller.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
    await controller.start();
    await controller.tick();
    await controller.tick();
    assert.equal(controller.status().replyError, "");
    assert.equal(controller.status().phase, "listening");
    const succeeded = events.filter((event) => event.name === "task.succeeded");
    assert.deepEqual(succeeded.map(({ task_kind, done, total, logCode }) => ({ task_kind, done, total, logCode })),
      [{ task_kind: "touch", done: 2, total: 2, logCode: "ok" }], "a completed task reports its success once, for the failure loop");
    assert.equal(/private-|wx-a/.test(JSON.stringify(succeeded)), false, "the success event carries no contact, script or account");
    assert.equal(events.filter((event) => event.name === "reply.backoff").length, 1);
    const beforeBackoffScans = scans;
    await controller.tick();
    assert.equal(scans, beforeBackoffScans);
    assert.equal(controller.status().replyError, "");
    nowMs += 30_000;
    failure = "";
    await controller.tick();
    assert.equal(sends, 1);
    assert.equal(controller.status().enabled, true);
    scanFailure = "wechat_window_changed";
    await controller.tick();
    assert.equal(controller.status().phase, "listening", "a reply failure keeps the run listening and retries later");
    scanFailure = "";
    const beforeRestartScans = scans;
    await controller.tick();
    assert.equal(scans, beforeRestartScans + 1, "after a window change the next poll scans again by itself");
    assert.equal(controller.status().phase, "listening");
    // A window change is no longer a stop: it is only recorded in the auto-reply diagnostics.
    assert.doesNotMatch(JSON.stringify(events), /private-good|private-bad|private-unique|private-duplicate|private-message|private-ai-error/u);
  } finally { await controller.dispose(); }
}

async function checkReplyFailureDiagnosticsAcrossRuns() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-reply-diagnostic-dedupe-"));
  const contact = { id: "private-contact", name: "private-name", allowed: true, wechatAccountId: "wx-a" };
  const events = [];
  let clock = new Date("2026-07-15T10:00:00+08:00");
  const controller = createWechatWorkflowController({
    rootDir, activeTouchDir: path.join(rootDir, "touch"), autoReplyDir: path.join(rootDir, "reply"),
    momentsDir: path.join(rootDir, "moments"), autoSchedule: false,
    now: () => clock, getAccount: () => "wx-a",
    logger: { event: (_module, name, details) => events.push({ name, ...details }) },
    reply: { runWorkflowStep: async () => ({ handled: false, status: "needs_attention",
      reasonCode: "workflow_window_changed", error: "窗口已变化" }) },
    executors: { touch: { prepareWorkflowTask: () => ({ contacts: [contact], script: "private-script" }),
      runWorkflowStep: async () => ({ status: "completed", progress: { done: 1, total: 1 } }) } }
  });
  try {
    await controller.addTask({ type: "touch", scheduledAt: "2026-07-15T11:00:00+08:00",
      payload: { contactIds: [contact.id], script: "private-script" } });
    await controller.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
    await controller.start();
    await controller.tick();
    await controller.tick();
    await controller.tick();
    assert.equal(events.filter((entry) => entry.name === "reply.result").length, 0,
      "future planned tasks must finish before reply can start");
    assert.equal(controller.status().phase, "scheduled");
    clock = new Date("2026-07-15T11:00:00+08:00");
    await controller.tick();
    await controller.tick();
    assert.equal(controller.status().phase, "listening", "a reply error keeps listening and retries later");
    await controller.pause();
    await controller.start();
    await controller.tick();
    assert.equal(events.filter((entry) => entry.name === "reply.result" && entry.reason === "workflow_window_changed").length, 2,
      "the same failure must be logged again after restart without an idle result between runs");
    await controller.tick();
    assert.equal(events.filter((entry) => entry.name === "reply.result").length, 2, "a failed reply waits before retrying instead of looping on its error");
    assert.doesNotMatch(JSON.stringify(events), /private-contact|private-name|private-script/u);
  } finally { await controller.dispose(); }
}

async function checkControlSnapshotAndPauseTrace() {
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-control-trace-"));
  const events = [];
  let releaseStep;
  let enteredStep;
  let rejectPause = false;
  let updates = 0;
  const entered = new Promise((resolve) => { enteredStep = resolve; });
  const controller = createWechatWorkflowController({
    rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
    autoSchedule: false, getAccount: () => "test-account", onUpdate: () => { updates += 1; },
    logger: { event: (_module, name, details) => events.push({ name, ...details }),
      begin: (_module, name, details) => {
        events.push({ name: `${name}.started`, ...details });
        return { end: (value) => events.push({ name: `${name}.finished`, ...value }),
          fail: () => events.push({ name: `${name}.exception` }) };
      } },
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { enteredStep(); await new Promise((resolve) => { releaseStep = resolve; }); return { handled: false }; },
      pauseWorkflow: async () => { if (rejectPause) throw new Error("pause_failed"); }
    }
  });
  // Auto reply is off until the user turns it on (user 2026-12-03: "自动回复……直接默认不开启").
  assert.equal(controller.status().replyEnabled, false, "auto reply starts off");
  await controller.setReplyEnabled(true);
  await controller.addRecipients(["private-customer"]);
  const stateFile = path.join(rootDir, "wechat_workflow", "state.json");
  const priorState = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;
  const priorUpdates = updates;
  assert.deepEqual(controller.controlSnapshot(), { enabled: false, phase: "paused", in_flight: false });
  assert.equal(updates, priorUpdates, "controlSnapshot must not emit state updates");
  assert.equal(fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null, priorState,
    "controlSnapshot must not write workflow state");
  const snapshotRoot = path.join(rootDir, "snapshot-only");
  let taskStamp = 1;
  const reads = { skipped: 0, unknown: 0, retry: 0, updates: 0 };
  const snapshotControl = createWechatWorkflowController({
    rootDir: snapshotRoot, autoReplyDir: path.join(snapshotRoot, "reply"), activeTouchDir: path.join(snapshotRoot, "touch"),
    momentsDir: path.join(snapshotRoot, "moments"), autoSchedule: false, getAccount: () => "test-account",
    onUpdate: () => { reads.updates += 1; },
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "private-customer" }], script: "private-script" }),
      workflowTaskStamp: () => taskStamp,
      describeSkippedWorkflowTask: () => { reads.skipped += 1; return {}; },
      describeUnknownWorkflowTask: () => { reads.unknown += 1; return {}; },
      canRetryWorkflowTask: () => { reads.retry += 1; return false; }
    } }
  });
  await snapshotControl.addTask({ type: "touch", payload: { contactIds: ["private-customer"], script: "private-script" } });
  const snapshotState = fs.readFileSync(path.join(snapshotRoot, "wechat_workflow", "state.json"), "utf8");
  const priorReads = { ...reads };
  snapshotControl.controlSnapshot();
  assert.deepEqual(reads, priorReads, "controlSnapshot must not inspect task executors or broadcast");
  assert.equal(fs.readFileSync(path.join(snapshotRoot, "wechat_workflow", "state.json"), "utf8"), snapshotState);
  await snapshotControl.setReplyEnabled(true);
  assert.equal(reads.skipped, priorReads.skipped, "an unrelated queue write must not reload historical contact lists");
  taskStamp += 1;
  await snapshotControl.setReplyEnabled(false);
  assert.equal(reads.skipped, priorReads.skipped + 1, "a changed checkpoint still invalidates the view");
  await snapshotControl.dispose();
  await controller.start();
  const ticking = controller.tick();
  await entered;
  const pausing = controller.pause();
  assert.equal(controller.controlSnapshot().in_flight, true);
  assert.equal(events.some((event) => event.name === "pause.finished"), false,
    "pause completion must wait for the in-flight step");
  releaseStep();
  await ticking; await pausing;
  assert.equal(events.filter((event) => event.name === "pause.started").at(-1)?.trigger_code, "user");
  assert.ok(events.some((event) => event.name === "pause.finished"));
  rejectPause = true;
  await assert.rejects(controller.pause(), /pause_failed/u);
  assert.ok(events.some((event) => event.name === "pause.exception"));
  rejectPause = false;
  await controller.dispose();
  assert.ok(events.some((event) => event.name === "control.disposed"));
}

async function checkTransientOcclusionSelfRecoveryAndDraftStreak() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-occlusion-draft-"));
  try {
    const contacts = [1, 2, 3, 4, 5].map((number) => ({
      id: `contact-${number}`, name: `客户${number}`, wechatId: `wxid_c_${number}`, wechatAccountId: "test-account"
    }));
    // Part 1: Transient send-point obstruction clears within the 90s wait window and resumes automatically.
    {
      let clock = Date.parse("2026-12-08T04:00:00.000Z");
      const contact2Plan = ["obscured", "sent"];
      let probes = 0;
      let enabled = true;
      const workflow = createTouchWorkflow({
        dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts.slice(0, 3),
        inspectSendPoint: async () => {
          probes += 1;
          if (probes === 2) enabled = false;
          return probes > 1;
        },
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        execute: async ({ contactId }) => {
          if (contactId === "contact-2") {
            const action = contact2Plan.shift() || "sent";
            if (action === "obscured") return { ok: false, send_attempted: false, blocked_reason: "wechat_send_point_obscured", rule_id: "wx2-r017" };
          }
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
      });
      const payload = workflow.prepareWorkflowTask({ script: "您好，发个确认消息。", contactIds: ["contact-1", "contact-2", "contact-3"] });
      const record = { id: "transient-occlusion", payload };
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
      const stepAfter = async (ms) => { clock += ms; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };

      assert.equal((await stepAfter(0)).status, "pending");
      assert.equal(loadTaskState(taskDir).results[0].status, "sent_verified");
      const w1 = await stepAfter(10 * 60_000);
      assert.equal(w1.status, "pending");
      assert.equal(w1.waitingReason, "wechat_send_point_obscured_wait");
      assert.equal(w1.retryAfterMs, 5000);
      assert.ok(loadTaskState(taskDir).results[1].send_point_obscured_started_at);
      const w2 = await stepAfter(5_000);
      assert.equal(w2.status, "pending");
      assert.equal(w2.waitingReason, "wechat_send_point_obscured_wait");
      assert.equal(w2.retryAfterMs, 5000);
      assert.equal(probes, 1);
      assert.deepEqual(contact2Plan, ["sent"], "a popup must not trigger another contact search or input");
      const paused = await workflow.runWorkflowStep(record, { isEnabled: () => enabled });
      assert.equal(paused.status, "pending");
      assert.deepEqual(contact2Plan, ["sent"], "pause during a visibility check wins over a clear point");
      assert.equal(loadTaskState(taskDir).current_index, 1);
      enabled = true;
      const recovered = await stepAfter(5_000);
      assert.equal(recovered.status, "pending");
      assert.equal(loadTaskState(taskDir).results[1].status, "sent_verified", "same contact completes automatically once popup clears");
      assert.equal(loadTaskState(taskDir).results[1].send_point_obscured_started_at, undefined);
      assert.equal(loadTaskState(taskDir).results[1].send_point_wait_evidence, undefined);
      const done = await stepAfter(10 * 60_000);
      assert.equal(done.status, "completed");
      assert.equal(loadTaskState(taskDir).results[2].status, "sent_verified");
    }

    // Unattempted image_click_point_obscured (e.g. Win11 ShellExperienceHost overlay) enters the same
    // 90s auto-recovery wait instead of skipping the contact immediately.
    {
      const { describeInterferingProcess } = require("./touch-workflow-evidence.cjs");
      assert.equal(describeInterferingProcess("ShellExperienceHost"), "Windows任务栏/通知浮层");
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-img-overlay-"));
      let clock = Date.parse("2026-12-24T12:00:00.000Z");
      const imgPlan = ["obscured", "sent"];
      const contacts = [{ id: "img-1", name: "测试一", wechatId: "wx_img_1", wechatAccountId: "acct-1" }];
      const workflow = createTouchWorkflow({
        dataDir: root,
        now: () => new Date(clock),
        random: () => 0,
        readContacts: () => contacts,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        inspectSendPoint: async () => true,
        execute: async (input) => {
          const action = imgPlan.shift() || "sent";
          if (action === "obscured") return { ok: false, send_attempted: false, blocked_reason: "image_click_point_obscured", rule_id: "image-r011" };
          input.onTransition?.("sent_verified", { real_send_status: "sent_verified" });
          return { ok: true, state: { real_send_status: "sent_verified" } };
        }
      });
      const payload = workflow.prepareWorkflowTask({ script: "您好。", contactIds: ["img-1"] });
      const record = { id: "img-overlay", payload };
      const w1 = await workflow.runWorkflowStep(record, { isEnabled: () => true });
      assert.equal(w1.status, "pending");
      assert.equal(w1.waitingReason, "wechat_send_point_obscured_wait");
      clock += 5_000;
      const done = await workflow.runWorkflowStep(record, { isEnabled: () => true });
      assert.equal(done.status, "completed");
      fs.rmSync(root, { recursive: true, force: true });

      // Persistent image_click_point_obscured must preserve its start timer and auto-pause after 90s.
      const pRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-img-overlay-90s-"));
      let pClock = Date.parse("2026-12-24T12:00:00.000Z");
      const pWorkflow = createTouchWorkflow({
        dataDir: pRoot,
        now: () => new Date(pClock),
        random: () => 0,
        readContacts: () => contacts,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        inspectSendPoint: async () => true,
        execute: async () => ({ ok: false, send_attempted: false, blocked_reason: "image_click_point_obscured", rule_id: "image-r011" })
      });
      const pRec = { id: "img-overlay-90s", payload: pWorkflow.prepareWorkflowTask({ script: "您好。", contactIds: ["img-1"] }) };
      assert.equal((await pWorkflow.runWorkflowStep(pRec, { isEnabled: () => true })).waitingReason, "wechat_send_point_obscured_wait");
      pClock += 5_000;
      assert.equal((await pWorkflow.runWorkflowStep(pRec, { isEnabled: () => true })).waitingReason, "wechat_send_point_obscured_wait");
      pClock += 85_000;
      const paused = await pWorkflow.runWorkflowStep(pRec, { isEnabled: () => true });
      assert.equal(paused.status, "needs_attention");
      assert.equal(paused.reasonCode, "wechat_send_point_obscured");
      fs.rmSync(pRoot, { recursive: true, force: true });
    }

    // Part 2: Consecutive atomic_draft_changed skips pause after 3 contacts EVEN IF an earlier contact already succeeded.
    {
      let clock = Date.parse("2026-12-08T05:00:00.000Z");
      const workflow = createTouchWorkflow({
        dataDir: root, now: () => new Date(clock), random: () => 0, readContacts: () => contacts,
        coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
        execute: async ({ contactId }) => contactId === "contact-1"
          ? { ok: true, state: { real_send_status: "sent_verified" } }
          : { ok: false, send_attempted: false, blocked_reason: "atomic_draft_changed" }
      });
      const payload = workflow.prepareWorkflowTask({ script: "您好，确认一下产品详情。", contactIds: contacts.map((c) => c.id) });
      const record = { id: "draft-streak-after-sent", payload };
      const taskDir = path.join(root, "workflow-tasks", require("node:crypto").createHash("sha256").update(record.id).digest("hex"));
      const stepAfter = async (ms) => { clock += ms; return workflow.runWorkflowStep(record, { isEnabled: () => true }); };

      assert.equal((await stepAfter(0)).status, "pending");
      assert.equal(loadTaskState(taskDir).results[0].status, "sent_verified");
      let last;
      for (let i = 0; i < 10 && last?.status !== "needs_attention"; i++) last = await stepAfter(10 * 60_000);
      assert.equal(last.status, "needs_attention", "3 consecutive atomic_draft_changed failures must pause even after a sent contact");
      assert.equal(last.reasonCode, "touch_early_failure_paused");
      assert.match(last.error, /文字草稿/u);
      assert.equal(loadTaskState(taskDir).status, "paused");
      assert.equal(loadTaskState(taskDir).results[4].send_attempted, false, "fifth contact must remain untouched");
      assert.equal(workflow.canRetryWorkflowTask(record, payload), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  await checkControlSnapshotAndPauseTrace();
  await checkRealReplyWorkflowRecovery();
  await checkReplyFailureDiagnosticsAcrossRuns();
  const rootDir = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-check-"));
  let clock = new Date(2026, 8, 2, 11, 0);
  let account = "test-account";
  let customerWaiting = false;
  const calls = [];
  let release = null;
  let held = false;
  const publishOutcomes = new Map();
  const executors = Object.fromEntries(["touch", "publish", "interact"].map((type) => [type, {
    prepareWorkflowTask: (_id, payload) => ({ ok: true, payload: { ...payload, contacts: (payload.contactIds || []).map((id) => ({ id, name: id })), maxPosts: payload.maxPosts || 1 } }),
    workflowDraft: () => ({ media: { media_kind: "images", media_count: 1, files: [{ name: "example.png" }] } }),
    workflowOutcome: (id) => publishOutcomes.get(id),
    runWorkflowStep: async (task) => {
      calls.push(task.title);
      if (task.title === "busy") return { status: "pending", progress: task.progress };
      if (held) await new Promise((resolve) => { release = resolve; });
      const progress = { done: task.progress.done + 1, total: task.progress.total };
      return { status: task.title === "unknown" ? "needs_attention" : progress.done >= progress.total ? "completed" : "pending", progress };
    }
  }]));
  const options = {
    rootDir, autoReplyDir: path.join(rootDir, "auto_reply"), activeTouchDir: path.join(rootDir, "active_touch"), momentsDir: path.join(rootDir, "moments"),
    now: () => clock, getAccount: () => account, executors, autoSchedule: false,
    reply: { runWorkflowStep: async ({ onProgress }) => {
      onProgress("正在从朋友圈返回聊天页面");
      if (customerWaiting) { calls.push("reply"); customerWaiting = false; onProgress("客户回复已发送"); return { handled: true }; }
      return { handled: false };
    } }
  };

  async function observedReadyOrder(tasks) {
    const remaining = [...tasks];
    const ordered = [];
    while (remaining.length) {
      const orderRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-order-"));
      const stateDir = path.join(orderRoot, "wechat_workflow");
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ version: 1, tasks: remaining }), "utf8");
      const orderControl = createWechatWorkflowController({
        rootDir: orderRoot,
        autoReplyDir: path.join(orderRoot, "reply"),
        activeTouchDir: path.join(orderRoot, "touch"),
        momentsDir: path.join(orderRoot, "moments"),
        now: () => clock,
        getAccount: () => "test-account",
        autoSchedule: false,
        executors: {}
      });
      const nextId = orderControl.status().nextTaskId;
      await orderControl.dispose();
      const nextIndex = remaining.findIndex((task) => task.id === nextId);
      assert.notEqual(nextIndex, -1, "every ready task must be reachable from the scheduler");
      ordered.push(remaining[nextIndex].title);
      remaining.splice(nextIndex, 1);
    }
    return ordered;
  }

  const unorderedSchedulerTasks = [
    { id: "00000000-0000-4000-8000-000000000001", type: "publish", title: "P1-undated", status: "pending", sequence: 1, accountName: "test-account" },
    { id: "00000000-0000-4000-8000-000000000002", type: "interact", title: "I2-due", status: "pending", sequence: 2, accountName: "test-account", repeat: "daily", startTime: "10:00" },
    { id: "00000000-0000-4000-8000-000000000003", type: "publish", title: "P3-due", status: "pending", sequence: 3, accountName: "test-account", scheduledAt: new Date(2026, 8, 2, 10, 30).toISOString() }
  ];
  const schedulerPermutations = [
    unorderedSchedulerTasks,
    [unorderedSchedulerTasks[0], unorderedSchedulerTasks[2], unorderedSchedulerTasks[1]],
    [unorderedSchedulerTasks[1], unorderedSchedulerTasks[0], unorderedSchedulerTasks[2]],
    [unorderedSchedulerTasks[1], unorderedSchedulerTasks[2], unorderedSchedulerTasks[0]],
    [unorderedSchedulerTasks[2], unorderedSchedulerTasks[0], unorderedSchedulerTasks[1]],
    [unorderedSchedulerTasks[2], unorderedSchedulerTasks[1], unorderedSchedulerTasks[0]]
  ];
  const schedulerOrders = await Promise.all(schedulerPermutations.map(observedReadyOrder));
  for (const order of schedulerOrders) {
    assert.deepEqual(order, ["I2-due", "P3-due", "P1-undated"], "P1 scheduler order must be invariant under input permutation");
  }
  assert.ok(schedulerOrders.every((order) => order.indexOf("I2-due") < order.indexOf("P1-undated")), "P2 a due interact task must precede an earlier-created undated publish task");
  const touchTask = { id: "00000000-0000-4000-8000-000000000004", type: "touch", title: "T4-touch", status: "pending", sequence: 4, accountName: "test-account" };
  const touchFirstOrders = await Promise.all(schedulerPermutations.map((tasks, index) => {
    const mixed = [...tasks];
    mixed.splice(index % (mixed.length + 1), 0, touchTask);
    return observedReadyOrder(mixed);
  }));
  assert.equal(touchFirstOrders.every((order) => order[0] === "T4-touch"), true, "P3 touch must remain first in every non-empty mixed ready set");
  {
    // 用户 2026-11-19：触达人数实时算。每天重复的任务前一天没跑完，第二天重置前已发出的人也要留在记录里。
    const rollRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-roll-"));
    const id = "00000000-0000-4000-8000-000000000005";
    fs.mkdirSync(path.join(rollRoot, "wechat_workflow"), { recursive: true });
    fs.mkdirSync(path.join(rollRoot, "moments", "planned_tasks"), { recursive: true });
    fs.writeFileSync(path.join(rollRoot, "moments", "planned_tasks", `${id}.json`), JSON.stringify({ id, type: "interact", payload: { maxPosts: 10 } }), "utf8");
    const yesterday = new Date(clock.getTime() - 86_400_000);
    const ymd = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
    fs.writeFileSync(path.join(rollRoot, "wechat_workflow", "state.json"), JSON.stringify({ version: 1, tasks: [
      { id, type: "interact", title: "daily-unfinished", status: "pending", sequence: 1, accountName: "test-account", repeat: "daily", startTime: "10:00",
        occurrenceDate: ymd, startedAt: yesterday.toISOString(), progress: { done: 4, total: 10 }, runs: [] }
    ] }), "utf8");
    const rollControl = createWechatWorkflowController({ rootDir: rollRoot, autoReplyDir: path.join(rollRoot, "reply"), activeTouchDir: path.join(rollRoot, "touch"),
      momentsDir: path.join(rollRoot, "moments"), now: () => clock, getAccount: () => "test-account", autoSchedule: false, executors: {} });
    const rolled = rollControl.refresh().state.tasks.find((task) => task.id === id);
    await rollControl.dispose();
    assert.equal(rolled.progress.done, 0, "the new day starts from zero");
    assert.deepEqual(rolled.runs.map(({ occurrence, done, unfinished }) => ({ occurrence, done, unfinished })), [{ occurrence: ymd, done: 4, unfinished: true }],
      "yesterday's unfinished sends stay in the history");
  }

  const control = createWechatWorkflowController(options);
  const replyOnlyRoot = path.join(rootDir, "reply-only");
  const replyOptions = { ...options, rootDir: replyOnlyRoot, autoReplyDir: path.join(replyOnlyRoot, "reply"),
    reply: { prepareWorkflowRecipients: (ids) => {
      if (!Array.isArray(ids) || ids.some((id) => id !== "selected")) throw new Error("联系人无效");
      return ids.map((id) => ({ id, name: "已选联系人", wechatAccountId: "test-account" }));
    } } };
  const replyOnly = createWechatWorkflowController(replyOptions);
  await assert.rejects(replyOnly.addRecipients(["unknown"]), /联系人无效/);
  await replyOnly.addRecipients(["selected"]);
  await replyOnly.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  assert.equal(replyOnly.status().tasks.length, 0, "Reply-only setup must not invent a touch task");
  assert.equal(replyOnly.status().enabled, false, "Saving recipients must not start messaging");
  await replyOnly.dispose();
  const savedReply = createWechatWorkflowController(replyOptions);
  assert.equal(savedReply.status().recipients[0].id, "selected", "Reply recipients persist without a touch task");
  await savedReply.dispose();
  const first = await control.addTask({ type: "touch", title: "touch", payload: { contactIds: ["a", "b"], script: "hello" } });
  await control.addTask({ type: "publish", title: "future", scheduledAt: new Date(2026, 8, 2, 18).toISOString(), payload: { content: "future" } });
  await control.addTask({ type: "publish", title: "undated", payload: { content: "later than a due publish of the same type" } });
  await control.addTask({ type: "publish", title: "due", scheduledAt: new Date(2026, 8, 2, 10).toISOString(), payload: { content: "now" } });
  const daily = await control.addTask({ type: "interact", title: "daily", repeat: "daily", startTime: "10:30", payload: { maxPosts: 1 } });
  assert.equal(control.status().enabled, false, "saving must not start WeChat");
  assert.equal(control.status().recipients.length, 2, "entire task audience enrolled before first send");
  assert.equal(control.status().tasks.find((task) => task.id === control.status().nextTaskId).title, "touch", "touch work must precede scheduled publish and interact work");
  await control.start();
  assert.equal(control.status().replyStatus, "准备接待客户");
  customerWaiting = true;
  await control.tick();
  assert.deepEqual(calls, ["touch"], "finite work must start before automatic reply");
  assert.equal(customerWaiting, true, "automatic reply must stay idle while finite work is due");
  await control.tick();
  await control.tick();
  await control.tick();
  await control.tick();
  assert.deepEqual(calls, ["touch", "touch", "due", "daily", "undated"], "finite tasks must chain without an ordinary reply poll between them");
  assert.equal(customerWaiting, true, "automatic reply must remain deferred until all due finite work finishes");
  await control.tick();
  assert.deepEqual(calls, ["touch", "touch", "due", "daily", "undated"], "automatic reply must also wait for future planned work");
  assert.equal(customerWaiting, true, "reply remains deferred while a future task is unfinished");
  await control.tick();
  assert.equal(calls.length, 5, "future work must neither start early nor let reply interrupt the plan");
  await assert.rejects(control.updateTask({ id: daily.task.id, type: "interact", payload: { maxPosts: 2 } }), /先暂停/);
  await control.pause();
  await control.updateTask({ id: daily.task.id, type: "interact", title: "daily", repeat: "daily", payload: { maxPosts: 2, commentGuidance: "new preference" } });
  await control.start();
  await control.tick();
  assert.equal(calls.length, 5, "editing tomorrow's daily arrangement must not repeat today's completed work");
  assert.equal(control.status().phase, "scheduled");
  await control.pause();
  await control.removeRecipient("a");
  await control.pause();
  await control.dispose();
  const restored = createWechatWorkflowController(options);
  assert.equal(restored.status().enabled, false, "restart requires explicit start");
  assert.deepEqual(restored.status().recipients.map((p) => p.id), ["b"]);
  assert.equal(restored.status().tasks.find((t) => t.id === first.task.id).status, "completed");
  account = "other-account";
  assert.equal(restored.status().recipients.length, 0, "audiences never cross accounts");
  account = "test-account";
  clock = new Date(2026, 8, 3, 11);
  await restored.start();
  assert.equal(restored.status().tasks.find((t) => t.id === daily.task.id).progress.total, 2, "tomorrow uses the edited daily target");
  await restored.tick();
  await restored.tick();
  assert.equal(restored.status().tasks.find((t) => t.title === "future").status, "missed");
  assert.equal(restored.status().tasks.find((t) => t.id === daily.task.id).lastCompletedDate, "2026-09-03");
  // 用户 2026-10-29：每天重复的任务每跑一次都要留记录（主页按这个算触达人数）；中间改过任务也不丢。
  assert.deepEqual(restored.status().tasks.find((t) => t.id === daily.task.id).runs.map((run) => run.occurrence), ["2026-09-02", "2026-09-03"]);
  await restored.pause();
  await restored.cancelTask(daily.task.id);
  assert.equal(restored.status().tasks.find((t) => t.id === daily.task.id).status, "cancelled", "completed daily tasks can stop future occurrences");
  const unknown = await restored.addTask({ type: "publish", title: "unknown", payload: { content: "one" } });
  await restored.start();
  await restored.tick();
  await restored.tick();
  assert.equal(calls.filter((c) => c === "unknown").length, 1, "unknown send must never automatically retry");
  assert.equal(restored.status().tasks.find((t) => t.id === unknown.task.id).status, "needs_attention");
  publishOutcomes.set(unknown.task.id, { status: "completed", progress: { done: 1, total: 1 } });
  restored.refresh();
  assert.equal(restored.status().tasks.find((t) => t.id === unknown.task.id).status, "completed", "manual verified publication updates the plan without resending");
  await restored.pause();
  await restored.addTask({ type: "touch", title: "held", payload: { contactIds: ["c", "d"], script: "hello" } });
  await restored.start();
  held = true;
  const step = restored.tick();
  while (!release) await Promise.resolve();
  const pause = restored.pause();
  assert.equal(restored.status().phase, "pausing");
  release(); held = false;
  await Promise.all([step, pause]);
  assert.equal(restored.status().enabled, false);
  assert.equal(restored.status().tasks.find((t) => t.title === "held").progress.done, 1);
  await restored.start(); await restored.tick();
  assert.equal(restored.status().tasks.find((t) => t.title === "held").status, "completed");
  await restored.pause();
  const busy = await restored.addTask({ type: "publish", title: "busy", scheduledAt: clock.toISOString(), payload: { content: "busy" } });
  await restored.start();
  await restored.tick();
  clock = new Date(2026, 8, 4, 11);
  restored.refresh();
  assert.equal(restored.status().tasks.find((t) => t.id === busy.task.id).status, "missed", "busy preflight cannot count as execution across dates");
  await restored.dispose();

  const scheduledRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-scheduled-preemption-"));
  let scheduledClock = new Date(2026, 8, 4, 10, 0);
  let scheduledReplyCalls = 0;
  let scheduledReplyOverride = null;
  let scheduledTaskCalls = 0;
  const scheduledReplyInputs = [];
  const scheduled = createWechatWorkflowController({
    rootDir: scheduledRoot, autoReplyDir: path.join(scheduledRoot, "reply"), activeTouchDir: path.join(scheduledRoot, "touch"), momentsDir: path.join(scheduledRoot, "moments"),
    now: () => scheduledClock, getAccount: () => "test-account", autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async (input) => {
        scheduledReplyCalls += 1;
        scheduledReplyInputs.push(input);
        const result = scheduledReplyOverride || { handled: false };
        scheduledReplyOverride = null;
        return result;
      }
    },
    executors: { publish: {
      prepareWorkflowTask: (_id, payload) => payload,
      runWorkflowStep: async () => { scheduledTaskCalls += 1; return { status: "completed", progress: { done: 1, total: 1 } }; }
    }, interact: {
      prepareWorkflowTask: (_id, payload) => payload,
      runWorkflowStep: async () => ({ status: "completed", progress: { done: 1, total: 1 } })
    }, touch: {
      prepareWorkflowTask: (_id, payload) => ({ ...payload, contacts: [{ id: "reply-contact" }] }),
      runWorkflowStep: async () => ({ status: "completed", progress: { done: 1, total: 1 } })
    } }
  });
  await scheduled.addRecipients(["reply-contact"]);
  await scheduled.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await scheduled.addTask({ type: "publish", scheduledAt: new Date(2026, 8, 4, 11, 0).toISOString(), payload: { content: "future" } });
  await scheduled.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await scheduled.start(); await scheduled.tick();
  assert.equal(scheduledReplyCalls, 0, "a future planned task must finish before automatic reply");
  scheduledClock = new Date(2026, 8, 4, 11, 0);
  await scheduled.tick();
  assert.equal(scheduledTaskCalls, 1, "a finite task must preempt automatic reply as soon as it becomes due");
  assert.equal(scheduledReplyCalls, 0);
  await scheduled.tick();
  assert.equal(scheduledReplyCalls, 1, "automatic reply begins after the planned task completes");
  assert.equal(scheduledReplyInputs[0].afterMoments, true, "publish must request chat restoration");
  await scheduled.pause();
  await scheduled.addTask({ type: "interact", payload: { maxPosts: 1 } });
  await scheduled.start();
  await scheduled.tick();
  scheduledReplyOverride = { handled: false, status: "busy" };
  await scheduled.tick();
  assert.equal(scheduledReplyInputs.at(-1).afterMoments, true, "interact must request chat restoration through a busy reply");
  scheduledReplyOverride = { handled: false, status: "paused", reasonCode: "workflow_paused" };
  await scheduled.tick();
  assert.equal(scheduledReplyInputs.at(-1).afterMoments, true, "paused reply must preserve chat restoration");
  await scheduled.tick();
  assert.equal(scheduledReplyInputs.at(-1).afterMoments, true, "the next reply must still restore chat");
  await scheduled.pause();
  await scheduled.addTask({ type: "touch", payload: { contactIds: ["reply-contact"], script: "test" } });
  await scheduled.start();
  await scheduled.tick(); await scheduled.tick();
  assert.equal(scheduledReplyInputs.at(-1).afterMoments, false, "touch must not request chat restoration");
  await scheduled.dispose();

  const batchRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-batch-"));
  const batch = createWechatWorkflowController({ ...options, rootDir: batchRoot, autoReplyDir: path.join(batchRoot, "reply") });
  await assert.rejects(batch.start(), /没有待执行任务/);
  assert.equal(batch.status().enabled, false, "empty plans cannot appear to start");
  await batch.setReplyEnabled(false);
  await batch.addTask({ type: "touch", title: "batch", payload: { contactIds: ["a"], script: "test" } });
  await batch.start(); await batch.tick();
  assert.equal(batch.status().phase, "completed");
  assert.equal(batch.status().enabled, false, "completed finite work releases the computer");
  await batch.addTask({ type: "publish", title: "unknown", payload: { content: "test" } });
  await batch.start(); await batch.tick();
  // A task that could not run is skipped; the unattended run still finishes and frees the computer.
  assert.equal(batch.status().phase, "completed", "a skipped task does not leave the run waiting for the customer");
  assert.equal(batch.status().enabled, false);
  await batch.dispose();

  const contentionRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-lock-contention-"));
  const contentionCalls = [];
  const contentionClock = new Date(2026, 8, 3, 11, 30);
  const contention = createWechatWorkflowController({
    rootDir: contentionRoot,
    autoReplyDir: path.join(contentionRoot, "reply"),
    activeTouchDir: path.join(contentionRoot, "touch"),
    momentsDir: path.join(contentionRoot, "moments"),
    now: () => contentionClock,
    getAccount: () => "test-account",
    autoSchedule: false,
    executors: {
      touch: {
        prepareWorkflowTask: () => ({ contacts: [{ id: "a" }], script: "test" }),
        runWorkflowStep: async (task) => {
          contentionCalls.push("touch");
          return { status: "pending", progress: task.progress, retryAfterMs: 1_000, result: { reason: "wechat_operation_busy" } };
        }
      },
      publish: {
        prepareWorkflowTask: (_id, payload) => payload,
        runWorkflowStep: async (task) => {
          contentionCalls.push("publish");
          return { status: "completed", progress: { done: 1, total: task.progress.total } };
        }
      }
    }
  });
  const contentionTouch = await contention.addTask({ type: "touch", payload: { contactIds: ["a"], script: "test" } });
  const contentionPublish = await contention.addTask({ type: "publish", scheduledAt: contentionClock.toISOString(), payload: { content: "due" } });
  await contention.start();
  await contention.tick();
  const contentionStatus = contention.status();
  assert.deepEqual(contentionCalls, ["touch"]);
  assert.equal(contentionStatus.tasks.find((task) => task.id === contentionTouch.task.id).notBefore, contentionClock.getTime() + 1_000);
  assert.equal(contentionStatus.tasks.find((task) => task.id === contentionTouch.task.id).waitingReason, "wechat_operation_busy", "lock contention must retain its bounded recovery reason");
  assert.equal(contentionStatus.nextTaskId, contentionPublish.task.id, "a lock-busy touch task must yield the next scheduler slot");
  await contention.tick();
  assert.deepEqual(contentionCalls, ["touch", "publish"]);
  await contention.dispose();

  const localAttentionRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-local-attention-"));
  let localAttentionReplyCalls = 0;
  const localAttentionCalls = [];
  const localAttention = createWechatWorkflowController({
    rootDir: localAttentionRoot, autoReplyDir: path.join(localAttentionRoot, "reply"), activeTouchDir: path.join(localAttentionRoot, "touch"), momentsDir: path.join(localAttentionRoot, "moments"),
    getAccount: () => "test-account", autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { localAttentionReplyCalls += 1; return { handled: false }; }
    },
    executors: {
      interact: {
        prepareWorkflowTask: (_id, payload) => ({ payload }),
        runWorkflowStep: async (task) => {
          localAttentionCalls.push("interact");
          return { status: "needs_attention", reasonCode: "moments_no_new_posts", error: "moments_no_new_posts", progress: task.progress };
        }
      },
      publish: {
        prepareWorkflowTask: (_id, payload) => payload,
        runWorkflowStep: async () => { localAttentionCalls.push("publish"); return { status: "completed", progress: { done: 1, total: 1 } }; }
      }
    }
  });
  await localAttention.addRecipients(["reply-contact"]);
  await localAttention.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  const localBlocked = await localAttention.addTask({ type: "interact", title: "local-block", payload: { maxPosts: 1 } });
  const localNext = await localAttention.addTask({ type: "publish", title: "still-runnable", payload: { content: "test" } });
  await localAttention.start(); await localAttention.tick();
  assert.equal(localAttention.status().tasks.find((task) => task.id === localBlocked.task.id).status, "needs_attention");
  assert.equal(localAttention.status().enabled, true, "a classified local task failure must not stop the unified workflow");
  assert.equal(localAttention.status().nextTaskId, localNext.task.id, "later pending work must remain selectable after a local failure");
  await localAttention.tick();
  assert.deepEqual(localAttentionCalls, ["interact", "publish"]);
  assert.equal(localAttentionReplyCalls, 0, "automatic reply must wait until later finite work finishes after a local failure");
  await localAttention.tick();
  assert.equal(localAttentionReplyCalls, 1, "automatic reply must resume after the remaining finite task completes");
  await localAttention.dispose();

  const globalAttentionRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-global-attention-"));
  let globalAttentionReplyCalls = 0;
  const globalAttention = createWechatWorkflowController({
    rootDir: globalAttentionRoot, autoReplyDir: path.join(globalAttentionRoot, "reply"), activeTouchDir: path.join(globalAttentionRoot, "touch"), momentsDir: path.join(globalAttentionRoot, "moments"),
    getAccount: () => "test-account", autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { globalAttentionReplyCalls += 1; return { handled: false }; }
    },
    executors: { interact: {
      prepareWorkflowTask: (_id, payload) => ({ payload }),
      runWorkflowStep: async (task) => ({ status: "needs_attention", reasonCode: "moments_interaction_outcome_unknown", error: "moments_interaction_outcome_unknown", progress: task.progress })
    } }
  });
  await globalAttention.addRecipients(["reply-contact"]);
  await globalAttention.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await globalAttention.addTask({ type: "interact", payload: { maxPosts: 1 } });
  await globalAttention.start(); await globalAttention.tick();
  // Unattended: an unknown interaction outcome skips that task (never redone) and the run goes on.
  assert.equal(globalAttention.status().enabled, true, "an unknown interaction outcome no longer stops the unified workflow");
  await globalAttention.tick();
  assert.equal(globalAttentionReplyCalls, 1, "automatic reply continues after the skipped interaction");
  await globalAttention.dispose();

  const brokenPayloadRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-broken-payload-"));
  const brokenPayloadOptions = {
    rootDir: brokenPayloadRoot, autoReplyDir: path.join(brokenPayloadRoot, "reply"), activeTouchDir: path.join(brokenPayloadRoot, "touch"), momentsDir: path.join(brokenPayloadRoot, "moments"),
    getAccount: () => "test-account", autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => ({ handled: false })
    },
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "a", name: "a" }], script: "test" }),
      runWorkflowStep: async () => { throw new Error("an invalid payload must never reach the touch executor"); }
    } }
  };
  const brokenPayloadSetup = createWechatWorkflowController(brokenPayloadOptions);
  const brokenPayloadTask = await brokenPayloadSetup.addTask({ type: "touch", payload: { contactIds: ["a"], script: "test" } });
  await brokenPayloadSetup.dispose();
  const brokenPayloadStateFile = path.join(brokenPayloadRoot, "wechat_workflow", "state.json");
  const brokenPayloadState = JSON.parse(fs.readFileSync(brokenPayloadStateFile, "utf8"));
  brokenPayloadState.tasks[0].enrolled = false;
  fs.writeFileSync(brokenPayloadStateFile, JSON.stringify(brokenPayloadState));
  const brokenPayloadFile = path.join(brokenPayloadRoot, "touch", "planned_tasks", `${brokenPayloadTask.task.id}.json`);
  fs.writeFileSync(brokenPayloadFile, "{invalid-json");
  const brokenPayload = createWechatWorkflowController(brokenPayloadOptions);
  await brokenPayload.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await brokenPayload.start(); await brokenPayload.tick();
  const brokenPayloadStatus = brokenPayload.status();
  const brokenPayloadRow = brokenPayloadStatus.tasks.find((task) => task.id === brokenPayloadTask.task.id);
  // Touch first, reply after (user, 2026-11-14): a touch task stopped for attention keeps automatic
  // reply from starting until the touch is dealt with; the corrupt task is still isolated and named.
  assert.equal(brokenPayloadStatus.enabled, false, "a touch needing attention keeps reply from starting");
  assert.equal(brokenPayloadStatus.replyStatus, "触达完成后再开始自动回复", "the waiting reason is the touch, never a broken executor");
  assert.notEqual(brokenPayloadStatus.replyError, "自动回复执行器不可用");
  await assert.rejects(brokenPayload.start(), /触达任务还没完成/u, "starting again says the touch must be finished first");
  assert.equal(brokenPayloadRow.status, "needs_attention");
  assert.equal(brokenPayloadRow.reasonCode, "touch_task_payload_incomplete");
  assert.match(brokenPayloadRow.error, new RegExp(brokenPayloadFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the task error must identify the corrupt payload file");
  await brokenPayload.dispose();

  const dailyPayloadRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-daily-broken-payload-"));
  let dailyPayloadClock = new Date(2026, 8, 3, 12, 0, 0);
  let dailyPayloadReplyCalls = 0;
  const dailyPayload = createWechatWorkflowController({
    rootDir: dailyPayloadRoot,
    autoReplyDir: path.join(dailyPayloadRoot, "reply"),
    activeTouchDir: path.join(dailyPayloadRoot, "touch"),
    momentsDir: path.join(dailyPayloadRoot, "moments"),
    now: () => dailyPayloadClock,
    getAccount: () => "test-account",
    autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { dailyPayloadReplyCalls += 1; return { handled: false }; }
    },
    executors: { interact: {
      prepareWorkflowTask: (_id, payload) => payload,
      runWorkflowStep: async () => { throw new Error("a corrupt daily payload must never reach the executor"); }
    } }
  });
  await dailyPayload.addRecipients(["reply-contact"]);
  await dailyPayload.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  const dailyPayloadTask = await dailyPayload.addTask({
    type: "interact",
    repeat: "daily",
    startTime: "23:59",
    payload: { maxPosts: 2 }
  });
  await dailyPayload.start();
  const dailyPayloadFile = path.join(dailyPayloadRoot, "moments", "planned_tasks", `${dailyPayloadTask.task.id}.json`);
  fs.writeFileSync(dailyPayloadFile, "{invalid-json");
  dailyPayloadClock = new Date(2026, 8, 4, 12, 0, 0);
  await dailyPayload.tick();
  const dailyPayloadStatus = dailyPayload.status();
  const dailyPayloadRow = dailyPayloadStatus.tasks.find((task) => task.id === dailyPayloadTask.task.id);
  assert.equal(dailyPayloadStatus.enabled, true, "a corrupt daily payload must stop only that task during refreshDay");
  assert.equal(dailyPayloadRow.status, "needs_attention");
  assert.equal(dailyPayloadRow.reasonCode, "moments_workflow_config_invalid");
  assert.equal(dailyPayloadReplyCalls, 1, "auto reply must continue after a daily payload is isolated");
  await dailyPayload.tick();
  assert.equal(dailyPayloadReplyCalls, 2);
  await dailyPayload.dispose();
  fs.rmSync(dailyPayloadRoot, { recursive: true, force: true });

  const cooldownRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-cooldown-"));
  let cooldownClock = new Date(2026, 8, 3, 12, 0, 0);
  let touchCalls = 0;
  let replyCalls = 0;
  const gapOrder = [];
  const cooldown = createWechatWorkflowController({
    rootDir: cooldownRoot, autoReplyDir: path.join(cooldownRoot, "reply"), activeTouchDir: path.join(cooldownRoot, "touch"), momentsDir: path.join(cooldownRoot, "moments"),
    now: () => cooldownClock, getAccount: () => "test-account", autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { replyCalls += 1; return { handled: false }; }
    },
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "a" }, { id: "b" }], script: "test" }),
      runWorkflowStep: async () => {
        touchCalls += 1;
        gapOrder.push("touch");
        return touchCalls === 1
          ? { status: "pending", progress: { done: 1, total: 2 }, retryAfterMs: 10_000, waitingReason: "touch_safety_interval" }
          : { status: "completed", progress: { done: 2, total: 2 } };
      }
    }, interact: {
      prepareWorkflowTask: () => ({ payload: { maxPosts: 1 } }),
      runWorkflowStep: async () => { gapOrder.push("interact"); return { status: "completed", progress: { done: 1, total: 1 } }; }
    } }
  });
  await cooldown.addRecipients(["reply-contact"]);
  await cooldown.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await cooldown.addTask({ type: "touch", payload: { contactIds: ["a", "b"], script: "test" } });
  await cooldown.addTask({ type: "interact", payload: { maxPosts: 1 } });
  await cooldown.start(); await cooldown.tick();
  assert.equal(cooldown.status().phase, "waiting_safety_interval");
  assert.equal(cooldown.status().nextTaskId, null, "the known contact interval must remove the task from the ready queue");
  assert.equal(cooldown.status().waitingTaskId, cooldown.status().tasks[0].id);
  assert.equal(cooldown.status().waitUntil, cooldownClock.getTime() + 10_000);
  await cooldown.tick();
  assert.equal(touchCalls, 1, "a contact must not be retried while its safety interval is still active");
  assert.deepEqual(gapOrder, ["touch"], "Moments must not run in the gap between two touch contacts (user 2026-11-04)");
  assert.equal(replyCalls, 0, "a deferred contact is unfinished finite work; reply must wait");
  cooldownClock = new Date(cooldownClock.getTime() + 10_000);
  await cooldown.tick();
  assert.equal(touchCalls, 2, "the deferred task resumes when its known interval ends");
  await cooldown.tick();
  assert.deepEqual(gapOrder, ["touch", "touch", "interact"], "Moments runs only after every touch contact");
  await cooldown.tick();
  assert.equal(replyCalls, 1, "reply begins only after the last contact finishes");
  assert.equal(workflowFailureReason("personal_wechat_main_window_not_found"), "personal_wechat_main_window_not_found");
  await cooldown.dispose();

  const attentionRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-attention-stop-"));
  let attentionReplyCalls = 0;
  let attentionTaskCalls = 0;
  const attention = createWechatWorkflowController({
    rootDir: attentionRoot, autoReplyDir: path.join(attentionRoot, "reply"), activeTouchDir: path.join(attentionRoot, "touch"), momentsDir: path.join(attentionRoot, "moments"),
    getAccount: () => "test-account", autoSchedule: false,
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => { attentionReplyCalls += 1; return { handled: false }; }
    },
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "a" }], script: "test" }),
      runWorkflowStep: async () => { attentionTaskCalls += 1; return { status: "needs_attention", error: "preflight_failed", progress: { done: 0, total: 1 } }; }
    } }
  });
  await attention.addRecipients(["reply-contact"]);
  await attention.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  await attention.addTask({ type: "touch", title: "blocked", payload: {} });
  await attention.addTask({ type: "touch", title: "must-wait", payload: {} });
  await attention.start(); await attention.tick();
  assert.equal(attentionTaskCalls, 1, "a blocked finite task must be recorded once");
  assert.equal(attentionReplyCalls, 0, "a due finite task must block automatic reply until its outcome is settled");
  assert.equal(attention.status().tasks[1].status, "pending", "later finite work must remain queued");
  // Unattended: the blocked task is skipped and the next one runs; nothing waits for the customer.
  assert.equal(attention.status().enabled, true, "a blocked finite task is skipped, not a stop");
  await attention.tick();
  assert.equal(attentionTaskCalls, 2, "the next finite task runs after the skipped one");
  await attention.dispose();

  const bulkRetryRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-bulk-retry-"));
  let replyPauseCalls = 0;
  const bulkControlEvents = [];
  const bulkRetry = createWechatWorkflowController({
    rootDir: bulkRetryRoot, autoReplyDir: path.join(bulkRetryRoot, "reply"), activeTouchDir: path.join(bulkRetryRoot, "touch"), momentsDir: path.join(bulkRetryRoot, "moments"),
    getAccount: () => "test-account", autoSchedule: false,
    logger: { event: () => undefined, begin: (_module, name, details) => {
      bulkControlEvents.push({ name, ...details }); return { end: () => undefined, fail: () => undefined };
    } },
    reply: {
      prepareWorkflowRecipients: async (ids) => ids.map((id) => ({ id, name: id })),
      runWorkflowStep: async () => ({ handled: false }),
      pauseWorkflow: async () => { replyPauseCalls += 1; }
    },
    executors: { touch: {
      prepareWorkflowTask: () => ({ contacts: [{ id: "safe" }, { id: "poisoned" }], script: "test" }),
      runWorkflowStep: async () => ({ status: "completed", progress: { done: 2, total: 2 } }),
      describeSkippedWorkflowTask: () => ({ skipped_records: [
        { contactId: "safe", status: "identity_skipped", retryable: true, retry_blocked_reason: "" },
        { contactId: "poisoned", status: "identity_skipped", retryable: false, retry_blocked_reason: "retry_skipped_poisoned_forbidden" }
      ], skipped_breakdown: { identity: 2, ai_failed: 0, pre_send: 0, outcome_unknown: 0 } }),
      retrySkippedWorkflowTask: () => ({
        ok: true, task: { current_index: 0, total: 2 }, retriedCount: 1, excludedCount: 1,
        excludedReasons: { retry_skipped_poisoned_forbidden: 1 }
      })
    } }
  });
  await bulkRetry.addRecipients(["reply-contact"]);
  await bulkRetry.setReplyEnabled(true); // auto reply is off by default (2026-12-03)
  const bulkRetryTask = await bulkRetry.addTask({ type: "touch", payload: { contactIds: ["safe", "poisoned"], script: "test" } });
  await bulkRetry.start(); await bulkRetry.tick(); await bulkRetry.tick();
  // 2026-11-18: a finished touch with someone still retryable holds reply until settled.
  assert.notEqual(bulkRetry.status().phase, "listening", "skipped people who can be retried hold reply");
  await bulkRetry.settleSkipped(bulkRetryTask.task.id);
  await bulkRetry.start(); await bulkRetry.tick();
  assert.equal(bulkRetry.status().phase, "listening");
  const bulkRetryResult = await bulkRetry.retrySkipped(bulkRetryTask.task.id);
  assert.equal(bulkControlEvents.filter((entry) => entry.name === "pause").at(-1)?.trigger_code, "retry_skipped");
  assert.equal(replyPauseCalls, 1, "bulk retry must safely stop automatic reply before changing persisted progress");
  assert.equal(bulkRetryResult.retriedCount, 1);
  assert.equal(bulkRetryResult.excludedCount, 1);
  assert.deepEqual(bulkRetryResult.excludedReasons, { retry_skipped_poisoned_forbidden: 1 });
  assert.equal(bulkRetry.status().enabled, false, "bulk retry must wait for an explicit start");
  assert.equal(bulkRetry.status().tasks[0].status, "pending");
  assert.equal(bulkRetry.status().tasks[0].skippedSettledAt, undefined, "trying the skipped people again clears the earlier 「不再重试」");
  await bulkRetry.start(); await bulkRetry.tick(); await bulkRetry.tick();
  assert.notEqual(bulkRetry.status().phase, "listening", "still someone to retry after the retry: reply waits again");
  await bulkRetry.settleSkipped(bulkRetryTask.task.id);
  await bulkRetry.start(); await bulkRetry.tick();
  assert.equal(bulkRetry.status().phase, "listening");
  assert.equal((await bulkRetry.retryAll()).ok, true);
  assert.equal(bulkControlEvents.filter((entry) => entry.name === "pause").at(-1)?.trigger_code, "retry_all");
  await bulkRetry.dispose();

  const retryRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-retry-"));
  let retryAllowed = true;
  const retryOptions = { ...options, rootDir: retryRoot, autoReplyDir: path.join(retryRoot, "reply"),
    executors: { interact: {
      prepareWorkflowTask: () => ({ payload: { maxPosts: 2 } }),
      runWorkflowStep: async () => ({ status: "needs_attention", error: "preflight_failed", progress: { done: 0, total: 2, liked: 0 } }),
      canRetryWorkflowTask: () => retryAllowed
    } }
  };
  const retry = createWechatWorkflowController(retryOptions);
  await retry.setReplyEnabled(false);
  const retryTask = await retry.addTask({ type: "interact", payload: { maxPosts: 2 } });
  await retry.start(); await retry.tick();
  await assert.rejects(retry.start(), /没有待执行任务/);
  await retry.dispose();
  const retryRestored = createWechatWorkflowController(retryOptions);
  assert.equal(retryRestored.status().lastTaskId, retryTask.task.id, "restart restores the displayed task");
  assert.equal(retryRestored.status().tasks[0].progress.liked, 0);
  retryAllowed = false;
  await assert.rejects(retryRestored.retryTask(retryTask.task.id), /不能直接重试/);
  retryAllowed = true;
  await retryRestored.retryTask(retryTask.task.id);
  assert.equal(retryRestored.status().tasks[0].status, "pending");
  assert.equal(retryRestored.status().enabled, false, "requeue needs a separate explicit start");
  await assert.rejects(retryRestored.deleteTasks([retryTask.task.id], true), /状态已变化/);
  await retryRestored.cancelTask(retryTask.task.id);
  const keptTask = await retryRestored.addTask({ type: "interact", payload: { maxPosts: 2 } });
  retryOptions.executors.interact.runWorkflowStep = async () => ({ status: "completed", progress: { done: 2, total: 2 } });
  await retryRestored.start();
  await assert.rejects(retryRestored.deleteTasks([retryTask.task.id]), /暂停/);
  await retryRestored.tick();
  await assert.rejects(retryRestored.deleteTasks([retryTask.task.id, keptTask.task.id], true), /状态已变化/);
  assert.equal(retryRestored.status().tasks.length, 2, "bulk validation is atomic");
  await retryRestored.deleteTasks([retryTask.task.id], true);
  assert.equal(retryRestored.status().tasks[0].id, keptTask.task.id, "cleanup preserves success");
  assert.equal(fs.existsSync(path.join(retryOptions.momentsDir, "planned_tasks", `${retryTask.task.id}.json`)), true, "deleting a list item preserves execution data");
  await retryRestored.dispose();
  const deletionRestored = createWechatWorkflowController(retryOptions);
  assert.equal(deletionRestored.status().tasks.length, 1, "deleted records do not return after restart");
  const archived = JSON.parse(fs.readFileSync(path.join(retryOptions.rootDir, "wechat_workflow", "state.json"), "utf8")).removedTasks;
  assert.equal(archived[0].id, retryTask.task.id, "removed metadata remains available after restart");
  assert.ok(archived[0].removedAt);
  await deletionRestored.deleteTasks([keptTask.task.id]);
  assert.equal(deletionRestored.status().lastTaskId, null);
  await deletionRestored.dispose();

  const expert = createAiExpertStore({ rootDir });
  expert.save({ expertRules: "回答简洁，不编造", businessKnowledge: "提供设备维护" });
  const before = expert.read();
  expert.saveConversation({ messages: [{ role: "user", content: "补充资料" }], expertRules: "新草稿", businessKnowledge: "新草稿" });
  assert.deepEqual(expert.read(), before, "interview drafts cannot silently replace live expert");
  assert.equal(expert.conversation().messages.length, 1);
  await checkFloatingProgress();
  await checkDiagnosticLoggerFailureIsolation();
  await checkRetryAndContinueIpc();
  await checkFailedRetryRecoveryGuards();
  await checkPresendDiagnosticLevels();
  await checkTouchStatusDoesNotRecoverActiveSend();
  await checkLiveWorkflowRecovery();
  await checkInterruptedSendRecoveryInSameProcess();
  await checkClickedAttentionPersistFailureRecovery();
  await checkSnapshotChangeIsExplained();
  await checkR008BoundedRecovery();
  await checkWechatWindowPause();
  await checkTransientOcclusionSelfRecoveryAndDraftStreak();
  await checkLoginWaitRetryRoundAndPreparing();
  await checkTouchCopyModes();
  await checkDraftsWrittenAhead();
  await checkLiveAccountGate();
  await checkRecipientsFollowContactSync();
  await checkR008PassportAttachmentCount();
  await checkR008PartialSend();
  await checkPreSendSkipCarriesDriverEvidence();
  await checkT5FourthReviewExits();
  await checkT5FourthReviewRulesAndEvidence();
  await checkR008EvidencePrivacy();
  await checkR008EvidencePrivacy("search-r014");
  await checkT5FourthReviewCircuit();
  await checkCircuitRejoinKeepsThirdContactRecovery();
  await checkNonIdentitySkipDropsOldSearchRule();
  await checkOldSearchRuleDoesNotEnterOtherSkipBills();
  await checkIdentityStreakClearsAfterManualOrVerifiedContact();
  await checkRejoinedIdentityStreakStartsEmpty();
  await checkMissingSearchResultsDoNotTripCircuit();
  await checkWorkflowDiagnostics();
  await checkInProgressTouchEdit();
  await checkUnknownTouchResolution();
  await checkUnknownTouchResolutionRecovery();
  await checkUnknownReasonQualityCounter();
  await checkReleaseTrainTouchUpgrades();
  const traceRoot = path.join(rootDir, "waiting-diagnostics");
  const traceLogger = require("./diagnostics.cjs").createDiagnosticLogger({ rootDir: traceRoot });
  let waitingForNextStep = true;
  const waitingControl = createWechatWorkflowController({ ...options,
    rootDir: traceRoot, autoReplyDir: path.join(traceRoot, "reply"), logger: traceLogger,
    executors: { interact: {
      prepareWorkflowTask: () => ({ payload: { maxPosts: 1 } }),
      runWorkflowStep: async () => ({ status: waitingForNextStep ? "pending" : "completed",
        progress: { done: waitingForNextStep ? 0 : 1, total: 1 } })
    } }
  });
  await waitingControl.setReplyEnabled(false);
  await waitingControl.addTask({ type: "interact", payload: { maxPosts: 1 } });
  await waitingControl.start(); await waitingControl.tick();
  const waitingTraceCount = traceLogger.readRecent(100).length;
  await waitingControl.tick(); await waitingControl.tick();
  assert.equal(traceLogger.readRecent(100).length, waitingTraceCount, "Unchanged pending tasks must not flood diagnostic history");
  waitingForNextStep = false;
  await waitingControl.tick();
  assert.equal(traceLogger.readRecent(100).some(entry => entry.event === "task_step.finished" && entry.details.status === "completed"), true,
    "Changed results must be retained even when their repeated begin was quiet");
  await waitingControl.dispose();

  // Regression: controlSnapshot() O(1) read without invoking describeSkippedWorkflowTask
  {
    const snapRoot = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-workflow-snapshot-"));
    let describeSkippedCalls = 0;
    const snapControl = createWechatWorkflowController({
      rootDir: snapRoot,
      autoReplyDir: path.join(snapRoot, "reply"),
      activeTouchDir: path.join(snapRoot, "touch"),
      momentsDir: path.join(snapRoot, "moments"),
      now: () => clock,
      getAccount: () => "test-account",
      autoSchedule: false,
      executors: {
        touch: {
          prepareWorkflowTask: () => ({ script: "您好", contacts: [{ id: "c1", name: "客户1" }] }),
          describeSkippedWorkflowTask: () => {
            describeSkippedCalls += 1;
            return { count: 0, items: [] };
          }
        }
      }
    });
    await snapControl.setReplyEnabled(false);
    await snapControl.addTask({ type: "touch", payload: { script: "您好", contactIds: ["c1"] } });
    describeSkippedCalls = 0;
    const snap = snapControl.controlSnapshot();
    assert.deepEqual(snap, { enabled: false, phase: "paused", in_flight: false });
    assert.equal(describeSkippedCalls, 0, "controlSnapshot() must be O(1) and must not invoke describeSkippedWorkflowTask");
    snapControl.status();
    assert.equal(describeSkippedCalls, 1, "full status() computes task view once");
    snapControl.controlSnapshot();
    assert.equal(describeSkippedCalls, 1, "subsequent controlSnapshot() still does not invoke describeSkippedWorkflowTask");
    await snapControl.dispose();
  }

  process.stdout.write("Workflow checks passed: priority, continuation, daily reset, restart, audience, unknown result, pause, expert drafts.\n");
  process.exitCode = 0;
}

async function checkReleaseTrainTouchUpgrades() {
  const root = trackedMkdtemp(path.join(os.tmpdir(), "xiaoxi-release-train-"));
  const touchDir = path.join(root, "touch");
  const replyDir = path.join(root, "reply");
  const momentsDir = path.join(root, "moments");
  fs.mkdirSync(touchDir, { recursive: true });
  fs.mkdirSync(replyDir, { recursive: true });
  fs.mkdirSync(momentsDir, { recursive: true });
  const diagEvents = [];
  const logger = {
    event: (module, name, details, meta) => diagEvents.push({ module, name, details, meta }),
    begin: () => ({ end() {}, fail() {} })
  };

  let clock = Date.parse("2026-12-08T01:00:00.000Z");
  const contacts = Array.from({ length: 10 }, (_, idx) => ({
    id: `rt-${idx + 1}`,
    name: `客户${idx + 1}`,
    wechatId: `wx_rt_${idx + 1}`,
    wechatAccountId: "acct-rt",
    allowed: true
  }));
  fs.writeFileSync(path.join(touchDir, "contacts.json"), JSON.stringify(contacts));

  const sendAttempts = {};
  let mode = "normal";
  const touchWorkflow = createTouchWorkflow({
    dataDir: touchDir,
    now: () => new Date(clock),
    random: () => 0,
    readContacts: () => contacts,
    autoRetryCheckpointInterval: 4,
    coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
    execute: async ({ contactId }) => {
      sendAttempts[contactId] = (sendAttempts[contactId] || 0) + 1;
      if (mode === "checkpoint") {
        if (contactId === "rt-2" && sendAttempts[contactId] <= 2) {
          return { ok: false, send_attempted: false, blocked_reason: "search_result_not_opened" };
        }
        return { ok: true, state: { real_send_status: "sent_verified" } };
      }
      if (contactId === "rt-2" && mode === "pause_second") {
        return { ok: false, send_attempted: false, blocked_reason: "batch_authorization_missing" };
      }
      return { ok: true, state: { real_send_status: "sent_verified" } };
    }
  });

  // (a) search_result_not_opened immediate 1-retry + (b) micro-batch checkpoint auto-retry at index 4 without jumping progress backward
  mode = "checkpoint";
  const cpPayload = touchWorkflow.prepareWorkflowTask({ script: "您好，想了解您的设备需求。", contactIds: contacts.map((c) => c.id) });
  const cpRecord = { id: "checkpoint-10", payload: cpPayload };
  const cpTaskDir = path.join(touchDir, "workflow-tasks", require("node:crypto").createHash("sha256").update(cpRecord.id).digest("hex"));
  let maxDoneSeen = 0;
  let checkpointSawRewind = false;
  let doneAfterCheckpoint = false;
  for (let i = 0; i < 30; i += 1) {
    clock += 60_000;
    const step = await touchWorkflow.runWorkflowStep(cpRecord, { isEnabled: () => true });
    assert.ok(step.progress.done >= maxDoneSeen, `progress.done must stay monotonic (${step.progress.done} < ${maxDoneSeen})`);
    maxDoneSeen = step.progress.done;
    const saved = loadTaskState(cpTaskDir);
    if (saved.last_auto_retry_checkpoint === 4 && saved.auto_retry_resume_index === 4) checkpointSawRewind = true;
    if (saved.results[1].status === "sent_verified" && saved.current_index < 10) doneAfterCheckpoint = true;
    if (step.status === "completed") break;
  }
  assert.equal(checkpointSawRewind, true, "micro-batch checkpoint must trigger at index 4 before reaching the end of the 10-contact list");
  assert.equal(doneAfterCheckpoint, true, "rt-2 must be retried and verified during checkpoint before reaching contact 10");
  const finalCp = loadTaskState(cpTaskDir);
  assert.equal(finalCp.status, "completed");
  for (const contact of contacts) {
    if (contact.id !== "rt-2") assert.equal(sendAttempts[contact.id], 1, `${contact.id} must only be sent once`);
  }

  // (c) Silent blocker logs error-level attention + cancel emits task.cancelled + canResume resumes without double-sending
  mode = "pause_second";
  for (const k of Object.keys(sendAttempts)) delete sendAttempts[k];
  const controller = createWechatWorkflowController({
    rootDir: root,
    activeTouchDir: touchDir,
    autoReplyDir: replyDir,
    momentsDir,
    now: () => new Date(clock),
    logger,
    autoSchedule: false,
    getAccount: () => "acct-rt",
    executors: { touch: { ...touchWorkflow, prepareWorkflowTask: (_id, payload) => touchWorkflow.prepareWorkflowTask(payload) } }
  });
  await controller.setReplyEnabled(false);
  const added = await controller.addTask({ type: "touch", payload: { contactIds: contacts.slice(0, 4).map((c) => c.id), script: "您好，想了解您的设备需求。" } });
  await controller.start();
  await controller.tick(); // rt-1 sent
  clock += 60_000;
  await controller.tick(); // rt-2 hits silent blocker -> needs_attention
  const localErr = diagEvents.find((e) => e.name === "task.local_attention");
  assert.ok(localErr, "task.local_attention must be logged");
  assert.equal(localErr.meta.level, "error", "non-pre-capsuled pause must log at error level to generate a failure capsule");
  await controller.pause();

  await controller.cancelTask(added.task.id);
  const cancelEvt = diagEvents.find((e) => e.name === "task.cancelled");
  assert.ok(cancelEvt, "cancelTask must log task.cancelled");
  assert.equal(cancelEvt.details.previous_status, "needs_attention");
  assert.equal(cancelEvt.details.done, 1);
  assert.equal(cancelEvt.details.total, 4);
  assert.equal(cancelEvt.details.remaining, 3);

  const cancelledView = controller.status().tasks.find((t) => t.id === added.task.id);
  assert.equal(cancelledView.status, "cancelled");
  assert.equal(cancelledView.canResume, true, "cancelled unfinished touch task must expose canResume");
  assert.equal(cancelledView.canRetry, false, "canRetry remains false so retryAll ignores cancelled tasks");
  await assert.rejects(() => controller.retryAll(false), /没有可重新加入/);

  mode = "normal";
  await controller.retryTask(added.task.id, true);
  assert.equal(controller.status().tasks.find((t) => t.id === added.task.id).status, "pending");
  await controller.start();
  for (let i = 0; i < 8 && controller.status().tasks[0].status !== "completed"; i += 1) {
    clock += 60_000;
    await controller.tick();
  }
  assert.equal(controller.status().tasks[0].status, "completed");
  assert.equal(sendAttempts["rt-1"], 1, "already sent rt-1 must never be sent twice after resuming cancelled task");
  assert.equal(sendAttempts["rt-2"], 2, "rt-2 retried once after mode cleared and succeeded");
  assert.equal(sendAttempts["rt-3"], 1);
  assert.equal(sendAttempts["rt-4"], 1);
  await controller.dispose();
  assert.equal(require("../shared/wechat-failure-policy.cjs").classifyWechatFailureReason("touch_binding_signature_mismatch").known, true);

  // (d) Pause & dispose must never stay stuck in "pausing" when inFlight rejects outside task try/catch.
  {
    const rejectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-workflow-pause-reject-"));
    temporaryDirectories.push(rejectRoot);
    const rejectGate = Promise.withResolvers();
    let replyPausedCount = 0;
    const rejectController = createWechatWorkflowController({
      rootDir: rejectRoot,
      activeTouchDir: touchDir,
      autoReplyDir: replyDir,
      momentsDir,
      now: () => new Date(clock),
      autoSchedule: false,
      getAccount: () => "acct-rt",
      executors: { touch: { ...touchWorkflow, prepareWorkflowTask: (_id, payload) => touchWorkflow.prepareWorkflowTask(payload) } },
      reply: {
        enroll: () => ({ enrolled: 1 }),
        resumeWorkflow: () => {},
        pauseWorkflow: async () => { replyPausedCount += 1; },
        runWorkflowStep: async () => {
          await rejectGate.promise;
          throw new Error("simulated reply step crash during pause");
        }
      }
    });
    await rejectController.setReplyEnabled(true);
    await rejectController.addTask({ type: "touch", payload: { contactIds: [contacts[0].id], script: "测试" } });
    // Mark the touch task completed by clearing it so reply step runs directly in runCycle().
    const [onlyTask] = rejectController.status().tasks;
    await rejectController.cancelTask(onlyTask.id);
    await rejectController.start();
    const tickPromise = rejectController.tick().catch(() => {});
    const pausePromise = rejectController.pause("double_space");
    assert.equal(rejectController.status().phase, "pausing", "phase enters pausing while inFlight is active");
    rejectGate.resolve();
    const pauseResult = await pausePromise;
    await tickPromise;
    assert.equal(pauseResult.ok, true, "pause must resolve cleanly even when inFlight rejects");
    assert.equal(rejectController.status().phase, "paused", "phase must transition to paused instead of staying stuck in pausing");
    assert.equal(replyPausedCount, 1, "reply.pauseWorkflow must still run after inFlight rejects");
    // Plan must be editable again (assertPlanEditable would throw if stuck in pausing).
    await rejectController.setReplyEnabled(false);
    await rejectController.setReplyEnabled(true);

    // Same guarantee for dispose() when inFlight rejects during app quit.
    const disposeGate = Promise.withResolvers();
    const disposeController = createWechatWorkflowController({
      rootDir: rejectRoot,
      activeTouchDir: touchDir,
      autoReplyDir: replyDir,
      momentsDir,
      now: () => new Date(clock),
      autoSchedule: false,
      getAccount: () => "acct-rt",
      executors: { touch: { ...touchWorkflow, prepareWorkflowTask: (_id, payload) => touchWorkflow.prepareWorkflowTask(payload) } },
      reply: {
        resumeWorkflow: () => {},
        pauseWorkflow: async () => { replyPausedCount += 1; },
        runWorkflowStep: async () => {
          await disposeGate.promise;
          throw new Error("simulated reply step crash during dispose");
        }
      }
    });
    await disposeController.start();
    const disposeTick = disposeController.tick().catch(() => {});
    const disposePromise = disposeController.dispose();
    disposeGate.resolve();
    await disposePromise;
    await disposeTick;
    assert.equal(replyPausedCount, 2, "dispose must still call reply.pauseWorkflow after inFlight rejects");
  }
}

main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; }).finally(() => {
  for (const dir of temporaryDirectories) {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
