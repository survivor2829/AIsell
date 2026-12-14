const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

const spawnCalls = [];
const operationEnds = [];
let mockAppPath = "C:\\packaged-app";
let hangNext = false;
let exitWithoutCloseNext = false;
let killedChildren = 0;
let nextStdout = "";

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "electron") return { app: { getAppPath: () => mockAppPath } };
  if (request === "./diagnostics.cjs") {
    return {
      diagnostics: () => ({
        begin: () => ({
          end: (details, outcome) => operationEnds.push({ details, outcome })
        })
      })
    };
  }
  if (request === "node:child_process") {
    return {
      spawn: (executable, args, options) => {
        spawnCalls.push({ executable, args, options });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {
          killedChildren += 1;
          return true;
        };
        if (hangNext) {
          hangNext = false;
        } else if (exitWithoutCloseNext) {
          exitWithoutCloseNext = false;
          queueMicrotask(() => {
            child.stdout.emit("data", Buffer.from('{"ok":true,"action":"moments-dry-run"}'));
            child.emit("exit", 0);
          });
        } else {
          queueMicrotask(() => {
            child.stdout.emit(
              "data",
              Buffer.from(nextStdout || '{"ok":true,"action":"moments-dry-run"}')
            );
            nextStdout = "";
            child.emit("close", 0);
          });
        }
        return child;
      }
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const modulePath = path.join(__dirname, "active-touch-ipc.cjs");
delete require.cache[require.resolve(modulePath)];
const { configureActiveTouchRuntime, parseExecutorOutput, runActiveTouch, runActiveTouchDev } = require(modulePath);
Module._load = originalLoad;

assert.equal(typeof parseExecutorOutput, "function", "executor output parser must be testable");

assert.deepEqual(
  parseExecutorOutput({ action: "input-message-dry-run", status: 1, stdout: "", stderr: "worker missing" }),
  {
    ok: false,
    action: "input-message-dry-run",
    blocked_reason: "executor_no_result",
    error: "worker missing",
    logs: []
  }
);

assert.equal(
  parseExecutorOutput({ action: "input-message-dry-run", status: 0, stdout: "{}", stderr: "" }).blocked_reason,
  "executor_result_invalid"
);
assert.equal(
  parseExecutorOutput({ action: "input-message-dry-run", status: 0, stdout: '{"ok":', stderr: "" }).blocked_reason,
  "executor_result_invalid"
);
assert.equal(
  parseExecutorOutput({ action: "status", status: 1, stdout: '{"ok":true}', stderr: "" }).blocked_reason,
  "executor_exit_failed"
);
assert.equal(
  parseExecutorOutput({ action: "status", error: new Error("spawn failed") }).blocked_reason,
  "executor_spawn_failed"
);
assert.equal(
  parseExecutorOutput({ action: "send", status: 1, stdout: '{"ok":false,"blocked_reason":"message_input_failed"}', stderr: "" }).blocked_reason,
  "message_input_failed"
);
assert.deepEqual(
  parseExecutorOutput({ action: "status", status: 0, stdout: '{"ok":true,"action":"status"}', stderr: "" }),
  { ok: true, action: "status" }
);

(async () => {
  const releasedOwners = [];
  let ownerSequence = 0;
  configureActiveTouchRuntime({
    dataDir: path.join("runtime-root", "active_touch"),
    coordinator: {
      acquire: () => ({ ok: true, lock: { owner: `owner-${++ownerSequence}` } }),
      release: (owner) => releasedOwners.push(owner)
    }
  });

  const routed = await runActiveTouchDev(["moments-dry-run", "--mode", "targeted", "--like"], { cliName: "moments_dry_run_cli.dev.cjs", timeoutMs: 100 });
  assert.equal(routed.ok, true);
  assert.equal(path.basename(spawnCalls[0].args[0]), "moments_dry_run_cli.dev.cjs");
  assert.deepEqual(spawnCalls[0].args.slice(-2), ["--data-dir", path.join("runtime-root", "active_touch")]);
  assert.equal(spawnCalls[0].options.env.XIAOXI_FAILURE_DIR, path.join("runtime-root", "failure-evidence"));
  assert.deepEqual(releasedOwners, ["owner-1"]);

  const isolated = await runActiveTouchDev(["moments-dry-run", "--mode", "targeted", "--like"], {
    cliName: "moments_dry_run_cli.dev.cjs",
    dataDir: "moments-data",
    timeoutMs: 100
  });
  assert.equal(isolated.ok, true);
  assert.deepEqual(spawnCalls[1].args.slice(-2), ["--data-dir", "moments-data"]);
  assert.equal(
    spawnCalls[1].options.env.XIAOXI_FAILURE_DIR,
    path.join("runtime-root", "failure-evidence"),
    "per-task data directories must not move failure evidence outside the exported runtime root"
  );
  assert.deepEqual(releasedOwners, ["owner-1", "owner-2"]);

  nextStdout = JSON.stringify({
    ok: false,
    action: "moments-comment",
    status: "blocked",
    blocked_reason: "moments_comment_send_button_ambiguous",
    stage: "draft_written",
    primary_reason: "moments_comment_send_button_ambiguous",
    cleanup_reason: "moments_comment_draft_close_unverified",
    verification_mode: "unique_green_component_geometry_v1",
    real_action_attempted: false,
    diagnostics: {
      composer_completed: true,
      send_button_count: 2
    }
  });
  const metadataFailure = await runActiveTouchDev(
    ["moments-comment", "--observation-id", "a".repeat(64)],
    { cliName: "moments_action_cli.dev.cjs", timeoutMs: 100 }
  );
  assert.equal(metadataFailure.stage, "draft_written");
  assert.equal(metadataFailure.primary_reason, "moments_comment_send_button_ambiguous");
  assert.equal(metadataFailure.cleanup_reason, "moments_comment_draft_close_unverified");
  const metadataOperation = operationEnds.at(-1);
  assert.equal(metadataOperation.details.stage, "draft_written");
  assert.equal(metadataOperation.details.primary_reason, "moments_comment_send_button_ambiguous");
  assert.equal(metadataOperation.details.cleanup_reason, "moments_comment_draft_close_unverified");
  assert.equal(metadataOperation.details.verification_mode, "unique_green_component_geometry_v1");
  assert.equal(metadataOperation.details.real_action_attempted, false);
  assert.deepEqual(metadataOperation.details.diagnostics, {
    composer_completed: true,
    send_button_count: 2
  });
  assert.equal(metadataOperation.outcome.code, "moments_comment_send_button_ambiguous");
  assert.equal(
    JSON.stringify(metadataOperation).includes("moments_comment_draft_close_unverified"),
    true,
    "cleanup failure should remain diagnostic context without replacing the primary outcome code"
  );

  const sendClickedAt = "2026-07-28T12:00:00.000Z";
  nextStdout = JSON.stringify({
    ok: false,
    action: "moments-comment",
    status: "outcome_unknown",
    blocked_reason: "moments-comment_outcome_unknown",
    stage: "send_clicked",
    send_clicked_at: sendClickedAt,
    primary_reason: "moments_comment_post_send_unverified",
    cleanup_reason: "moments_comment_draft_close_unverified",
    verification_mode: "post_send_state_transition",
    real_action_attempted: true,
    diagnostics: {
      send_button_clicked: true,
      composer_completed: false
    }
  });
  await runActiveTouchDev(
    ["moments-comment", "--observation-id", "b".repeat(64)],
    { cliName: "moments_action_cli.dev.cjs", timeoutMs: 100 }
  );
  const clickedOperation = operationEnds.at(-1);
  assert.equal(clickedOperation.details.stage, "send_clicked");
  assert.equal(clickedOperation.details.send_clicked_at, sendClickedAt);
  assert.equal(clickedOperation.details.primary_reason, "moments_comment_post_send_unverified");
  assert.equal(clickedOperation.details.real_action_attempted, true);
  assert.equal(clickedOperation.outcome.code, "moments_comment_post_send_unverified");

  nextStdout = JSON.stringify({
    ok: false,
    action: "moments-comment",
    status: "outcome_unknown",
    blocked_reason: "moments-comment_outcome_unknown",
    primary_reason: "moments_comment_driver_failed",
    real_action_attempted: null,
    state: {
      real_action_attempted: true
    }
  });
  await runActiveTouchDev(
    ["moments-comment", "--observation-id", "c".repeat(64)],
    { cliName: "moments_action_cli.dev.cjs", timeoutMs: 100 }
  );
  assert.equal(
    operationEnds.at(-1).details.real_action_attempted,
    null,
    "an explicit top-level unknown outcome must not inherit a stale nested attempted value"
  );

  exitWithoutCloseNext = true;
  const exited = await runActiveTouchDev(["moments-dry-run", "--mode", "targeted", "--like"], { cliName: "moments_dry_run_cli.dev.cjs", timeoutMs: 500 });
  assert.equal(exited.ok, true, "a complete result must not wait forever when exit is observed without close");
  assert.deepEqual(releasedOwners, ["owner-1", "owner-2", "owner-3", "owner-4", "owner-5", "owner-6"]);

  hangNext = true;
  const timedOut = await runActiveTouchDev(["moments-dry-run", "--mode", "targeted", "--like"], { cliName: "moments_dry_run_cli.dev.cjs", timeoutMs: 5 });
  assert.equal(timedOut.blocked_reason, "executor_timeout");
  assert.equal(killedChildren, 1);
  const stop = new AbortController();
  hangNext = true;
  const reading = runActiveTouchDev(["moments-dry-run"], {
    cliName: "moments_dry_run_cli.dev.cjs", inProcess: false, signal: stop.signal, timeoutMs: 3000
  });
  stop.abort();
  assert.equal((await reading).blocked_reason, "powershell_aborted");
  assert.equal(killedChildren, 2, "pause also stops an isolated read worker");
  assert.deepEqual(releasedOwners, Array.from({ length: 8 }, (_, i) => `owner-${i + 1}`), "timeout and pause both release the lock once");

  // --- Wave 3 Track 2: readContacts cache + in-process fast-path + 8,244-contact benchmark ---
  const stateMachine = require(path.resolve(__dirname, "..", "..", "rpa", "active_touch", "state_machine.cjs"));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-wave3-ipc-"));
  try {
    const pauseSearch = new AbortController();
    const partDir = path.join(tempDir, "a".repeat(105), "b".repeat(105), "0");
    fs.mkdirSync(partDir, { recursive: true });
    const search = runActiveTouch(["click-search-result-dry-run"], { dataDir: partDir, signal: pauseSearch.signal });
    const permit = spawnCalls.at(-1).options.env.XIAOXI_PREPARATION_PERMIT;
    assert.ok(permit && fs.existsSync(permit));
    if (process.platform === "win32") assert.ok(permit.startsWith("\\\\?\\"), "long multipart paths must work in Windows PowerShell");
    pauseSearch.abort();
    assert.equal(fs.existsSync(permit), false, "pause revokes the search before the worker returns");
    assert.equal((await search).blocked_reason, "workflow_paused", "a late search cannot reopen the workflow");
    const latePause = new AbortController();
    nextStdout = JSON.stringify({ ok: false, blocked_reason: "wechat_search_network_lookup_misclick",
      landing_recovered: false, poisoned_candidate: { fingerprint: "blocked" } });
    const landing = runActiveTouch(["click-search-result-dry-run"], { dataDir: partDir, signal: latePause.signal });
    latePause.abort();
    assert.equal((await landing).poisoned_candidate.fingerprint, "blocked", "a pause cannot erase a wrong landing");
    assert.equal(killedChildren, 2, "let the worker release any pressed key/button");
    const contactsFile = path.join(tempDir, "contacts.json");
    const largeContacts = Array.from({ length: 8244 }, (_, idx) => ({
      id: `c-${idx + 1}`,
      name: `张伟测试客户${String(idx + 1).padStart(4, "0")}`,
      allowed: true
    }));
    fs.writeFileSync(contactsFile, JSON.stringify({ contacts: largeContacts }), "utf8");

    const firstRead = stateMachine.readContacts(tempDir);
    assert.equal(firstRead.length, 8244);
    firstRead[0].name = "MUTATED";
    const secondRead = stateMachine.readContacts(tempDir);
    assert.equal(secondRead[0].name, "张伟测试客户0001", "readContacts cache must return shallow-cloned rows");

    const sel1 = stateMachine.selectCustomer(tempDir, "c-1", tempDir);
    assert.equal(sel1.ok, true);
    const sel2 = stateMachine.selectCustomer(tempDir, "c-1", tempDir);
    assert.equal(sel2.ok, true);
    assert.deepEqual(sel2.state.title_near_names, sel1.state.title_near_names);

    // Cache invalidation when contacts.json changes
    largeContacts[0].name = "李明远测试客户0001";
    fs.writeFileSync(contactsFile, JSON.stringify({ contacts: largeContacts }), "utf8");
    const updatedRead = stateMachine.readContacts(tempDir);
    assert.equal(updatedRead[0].name, "李明远测试客户0001");

    // Enable real desktop app path for in-process fast-path tests
    mockAppPath = path.resolve(__dirname, "..", "..");
    configureActiveTouchRuntime({
      dataDir: tempDir,
      coordinator: {
        acquire: () => ({ ok: true, lock: { owner: `owner-${++ownerSequence}` } }),
        release: (owner) => releasedOwners.push(owner)
      }
    });
    const spawnsBeforeInProcess = spawnCalls.length;
    process.env.XIAOXI_FAILURE_TRACE = "outer-trace";
    process.env.XIAOXI_FAILURE_DIR = "outer-dir";

    const inProcStatus = await runActiveTouchDev(["status"], { timeoutMs: 5000 });
    assert.equal(inProcStatus.ok, true);
    assert.equal(inProcStatus.action, "status");
    assert.equal("baseDir" in inProcStatus, false, "in-process result must strip baseDir");
    assert.equal(spawnCalls.length, spawnsBeforeInProcess, "status must run in-process with 0 spawn calls");
    assert.equal(process.env.XIAOXI_FAILURE_TRACE, "outer-trace");

    const inProcSelect = await runActiveTouchDev(["select-customer", "--id", "c-1"], { timeoutMs: 5000 });
    assert.equal(inProcSelect.ok, true);
    assert.equal(inProcSelect.state.selected_customer.id, "c-1");
    assert.equal(spawnCalls.length, spawnsBeforeInProcess, "select-customer must run in-process with 0 spawn calls");
    assert.equal(process.env.XIAOXI_FAILURE_TRACE, "outer-trace", "XIAOXI_FAILURE_TRACE restored after non-status call");
    assert.equal(process.env.XIAOXI_FAILURE_DIR, "outer-dir", "XIAOXI_FAILURE_DIR restored after non-status call");

    const inProcMomentsBlocked = await runActiveTouchDev(["moments-dry-run", "--mode", "targeted"], {
      cliName: "moments_dry_run_cli.dev.cjs",
      timeoutMs: 5000
    });
    assert.equal(inProcMomentsBlocked.ok, false);
    assert.equal(inProcMomentsBlocked.blocked_reason, "moments_action_missing");
    assert.equal(spawnCalls.length, spawnsBeforeInProcess, "moments_dry_run_cli.dev.cjs must run in-process with 0 spawn calls");
    const lastOp = operationEnds.at(-1);
    assert.equal(lastOp.details.process_pid, process.pid);
    assert.equal(lastOp.outcome.code, "moments_action_missing");

    // Guard: options.inProcess === false falls back to spawn
    await runActiveTouchDev(["status"], { inProcess: false, timeoutMs: 100 });
    assert.equal(spawnCalls.length, spawnsBeforeInProcess + 1, "options.inProcess=false must use spawn");

    // Benchmark: real subprocess vs in-process on 8,244 contacts
    const { spawnSync } = require("node:child_process");
    const cliScript = path.resolve(__dirname, "..", "..", "rpa", "active_touch", "active_touch_cli.dev.cjs");
    const subRuns = 3;
    const subStart = performance.now();
    for (let i = 0; i < subRuns; i += 1) {
      const res = spawnSync(process.execPath, [cliScript, "select-customer", "--id", "c-1", "--data-dir", tempDir], {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024
      });
      assert.equal(res.status, 0);
    }
    const subprocessMs = (performance.now() - subStart) / subRuns;

    const inProcRuns = 10;
    const inProcStart = performance.now();
    for (let i = 0; i < inProcRuns; i += 1) {
      const res = await runActiveTouchDev(["select-customer", "--id", "c-1"], { timeoutMs: 5000 });
      assert.equal(res.ok, true);
    }
    const inProcessMs = (performance.now() - inProcStart) / inProcRuns;
    console.log(
      `benchmark(8244_contacts): subprocess_ms=${subprocessMs.toFixed(1)} in_process_ms=${inProcessMs.toFixed(1)} speedup=${(subprocessMs / Math.max(0.05, inProcessMs)).toFixed(1)}x`
    );
    assert.ok(inProcessMs < subprocessMs, "in-process fast-path must be faster than subprocess");
  } finally {
    delete process.env.XIAOXI_FAILURE_TRACE;
    delete process.env.XIAOXI_FAILURE_DIR;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log("active-touch IPC self-check passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
