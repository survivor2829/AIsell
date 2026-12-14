"use strict";
// The long-lived PowerShell for read-only observations (powershell_host.cjs).
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createPowerShellHost } = require("./powershell_host.cjs");

async function main() {
  if (process.platform !== "win32") { console.log("powershell host self-check skipped (not Windows)"); return; }
  const host = createPowerShellHost();
  try {
    let answer = await host.run('@{ ok = $true; name = "李明远" } | ConvertTo-Json -Compress', {}, 30_000);
    assert.deepEqual(JSON.parse(answer.stdout), { ok: true, name: "李明远" }, "Chinese output survives");

    answer = await host.run('$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; @{ ok = $false; reason = "早退" } | ConvertTo-Json -Compress; exit; "after"', {}, 10_000);
    assert.deepEqual(JSON.parse(answer.stdout), { ok: false, reason: "早退" }, "exit ends the script, not the host, even after a script changes the console encoding");
    assert.equal(host.running, true);

    answer = await host.run('[Environment]::GetEnvironmentVariable("XIAOXI_TITLE_NEAR_NAMES")', { XIAOXI_TITLE_NEAR_NAMES: "[\"甲\"]" }, 10_000);
    assert.equal(answer.stdout, "[\"甲\"]");
    answer = await host.run('"[" + [Environment]::GetEnvironmentVariable("XIAOXI_TITLE_NEAR_NAMES") + "]"', {}, 10_000);
    assert.equal(answer.stdout, "[]", "a value the previous request set never reaches the next one");

    // CI 2026-11-17 (English Windows): a Chinese value arrived garbled through the console
    // code page; a customer's name garbled that way would fail every title check. The transport
    // is base64, so even a script switching the host's console to code page 437 changes nothing.
    await host.run('[Console]::InputEncoding = [Text.Encoding]::GetEncoding(437); [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437); "switched"', {}, 10_000);
    answer = await host.run('[Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION") + "|" + "清洁机器人炎枫"', { XIAOXI_EXPECTED_CONVERSATION: "清洁机器人森礼19101706971" }, 10_000);
    assert.equal(answer.stdout, "清洁机器人森礼19101706971|清洁机器人炎枫", "Chinese names survive whatever the console code page");

    await host.run('$leftover = 7; "set"', {}, 10_000);
    answer = await host.run('"[" + $leftover + "]"', {}, 10_000);
    assert.equal(answer.stdout, "[]", "each request runs in its own runspace");

    answer = await host.run('[System.Threading.Thread]::CurrentThread.ApartmentState.ToString()', {}, 10_000);
    assert.equal(answer.stdout, "STA", "clipboard reads need STA");

    const started = Date.now();
    answer = await host.run("Start-Sleep -Seconds 30", {}, 1500);
    assert.equal(answer.timedOut, true, "a request that does not answer in time times out");
    assert.ok(Date.now() - started < 10_000);
    assert.equal(host.running, false, "and the host is stopped");
    answer = await host.run('"fresh"', {}, 30_000);
    assert.equal(answer.stdout, "fresh", "the next request starts a new host");

    // Real scripts open with the DPI context and the parent guard. The guard starts once per
    // process; a later script in the same host must not exit (2026-11-17 real run: every
    // hosted conversation check after the first came back empty and the contact was skipped).
    const driverSource = require("node:fs").readFileSync(require.resolve("./wechat_window_driver.cjs"), "utf8");
    const prefix = driverSource.split("const DPI_AWARE_POWERSHELL = `")[1].split("\n`;")[0];
    for (let index = 0; index < 3; index += 1) {
      answer = await host.run(`${prefix}\n@{ ok = $true; run = ${index} } | ConvertTo-Json -Compress`, { XIAOXI_PARENT_PID: String(process.pid) }, 30_000);
      assert.deepEqual(JSON.parse(answer.stdout.trim()), { ok: true, run: index }, `script ${index + 1} with the real prefix answers`);
    }
    answer = await host.run(`${prefix}\n"should not run"`, { XIAOXI_PARENT_PID: "1" }, 30_000);
    assert.equal(answer.stdout.trim(), "", "a script for another parent still exits");

    const calls = [];
    for (let index = 0; index < 5; index += 1) calls.push(host.run(`"${index}"`, {}, 10_000));
    assert.deepEqual((await Promise.all(calls)).map((item) => item.stdout), ["0", "1", "2", "3", "4"], "requests run one at a time in order");

    const timed = Date.now();
    for (let index = 0; index < 5; index += 1) await host.run('"x"', {}, 10_000);
    const perCall = (Date.now() - timed) / 5;
    assert.ok(perCall < 600, `a warm call is far below a new process (${perCall} ms)`);

    answer = await host.run('"x"', {}, 10_000);
    assert.equal(answer.stderr, "", "clean call has empty stderr");

    // [Console]::Error capture & restoration across requests.
    answer = await host.run('[Console]::Error.WriteLine("moments_probe_stage:bootstrap"); "ok"', {}, 10_000);
    assert.equal(answer.stdout.trim(), "ok");
    assert.ok(answer.stderr.includes("moments_probe_stage:bootstrap"), "captures [Console]::Error output");

    answer = await host.run('"clean_after_console_err"', {}, 10_000);
    assert.equal(answer.stdout.trim(), "clean_after_console_err");
    assert.equal(answer.stderr, "", "[Console]::Error is restored and does not leak to next request");

    answer = await host.run('[Console]::Error.WriteLine("console_err_line"); Write-Error "stream_err_line" -ErrorAction Continue; "both"', {}, 10_000);
    assert.equal(answer.stdout.trim(), "both");
    assert.ok(answer.stderr.includes("console_err_line"), "includes [Console]::Error");
    assert.ok(answer.stderr.includes("stream_err_line"), "includes $ps.Streams.Error");

    // Add-Type elision across repeated calls & type-conflict fallback.
    const addTypeScriptV1 = `Add-Type @"\npublic static class PsHostElisionProbe {\n  public static string Greet() { return "v1"; }\n}\n"@\n[PsHostElisionProbe]::Greet()`;
    const addTypeScriptV2 = `Add-Type @"\npublic static class PsHostElisionProbe {\n  public static string Greet() { return "v2"; }\n}\n"@\n[PsHostElisionProbe]::Greet()`;
    answer = await host.run(addTypeScriptV1, {}, 30_000);
    assert.equal(answer.stdout.trim(), "v1", "first Add-Type call compiles and runs");
    assert.equal(answer.stderr.trim(), "", "first Add-Type call has no stderr");

    answer = await host.run(addTypeScriptV1, {}, 10_000);
    assert.equal(answer.stdout.trim(), "v1", "repeated Add-Type call reuses compiled type");
    assert.equal(answer.stderr.trim(), "", "elided Add-Type call does not recompile or error");

    answer = await host.run(addTypeScriptV2, {}, 10_000);
    assert.deepEqual(answer, { hostUnavailable: true, cause: "powershell_host_type_conflict" }, "changed type definition triggers transparent fallback");
    assert.equal(host.running, true, "type conflict does not kill the warm host");

    host.stop();
    answer = await host.run(addTypeScriptV2, {}, 30_000);
    assert.equal(answer.stdout.trim(), "v2", "stop() clears compiledTypeFingerprints so restarted host compiles v2");

    // Benchmark cold powershell.exe + Add-Type vs warm powershell_host (elided Add-Type).
    const encodedCold = Buffer.from(addTypeScriptV2, "utf16le").toString("base64");
    const coldRuns = 3;
    const coldStart = performance.now();
    for (let index = 0; index < coldRuns; index += 1) {
      const coldResult = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedCold], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000
      });
      assert.equal(coldResult.status, 0, "cold Add-Type run succeeds");
      assert.equal(String(coldResult.stdout || "").trim(), "v2");
    }
    const coldMs = (performance.now() - coldStart) / coldRuns;

    const warmRuns = 5;
    const warmStart = performance.now();
    for (let index = 0; index < warmRuns; index += 1) {
      const warmResult = await host.run(addTypeScriptV2, {}, 10_000);
      assert.equal(warmResult.stdout.trim(), "v2");
    }
    const warmMs = (performance.now() - warmStart) / warmRuns;
    console.log(`benchmark: cold_ms=${coldMs.toFixed(1)} warm_ms=${warmMs.toFixed(1)} speedup=${(coldMs / Math.max(0.1, warmMs)).toFixed(1)}x`);
    assert.ok(warmMs < coldMs, `warm host (${warmMs.toFixed(1)} ms) is faster than cold powershell.exe (${coldMs.toFixed(1)} ms)`);
  } finally {
    host.stop();
  }
  const broken = createPowerShellHost({ spawnProcess: () => { throw new Error("blocked"); } });
  assert.equal((await broken.run('"x"')).hostUnavailable, true, "a host that cannot start lets the caller fall back");

  const { EventEmitter } = require("node:events");
  const mockTimeoutHost = createPowerShellHost({
    spawnProcess: () => {
      const proc = new EventEmitter();
      proc.stdin = new EventEmitter();
      proc.stdin.write = () => {
        queueMicrotask(() => proc.stderr.emit("data", Buffer.from("moments_probe_stage:window_identity\n")));
      };
      proc.stdin.end = () => {};
      proc.stdout = new EventEmitter();
      proc.stdout.setEncoding = () => {};
      proc.stderr = new EventEmitter();
      proc.stderr.setEncoding = () => {};
      proc.kill = () => true;
      return proc;
    }
  });
  const timedOutMock = await mockTimeoutHost.run('"hang"', {}, 1000);
  assert.equal(timedOutMock.timedOut, true);
  assert.ok(String(timedOutMock.stderr || "").includes("moments_probe_stage:window_identity"), "timeout returns stderr captured before stop()");
  const stop = new AbortController();
  const observing = mockTimeoutHost.run('"slow read"', {}, 30000, stop.signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mockTimeoutHost.running, true);
  const queuedStop = new AbortController();
  const queued = mockTimeoutHost.run('"queued read"', {}, 30000, queuedStop.signal);
  queuedStop.abort();
  assert.deepEqual(await queued, { aborted: true });
  assert.equal(mockTimeoutHost.running, true, "cancelling a queued read must leave its predecessor running");
  stop.abort();
  assert.deepEqual(await observing, { aborted: true }, "pause must not retry the read in a new process");
  assert.equal(mockTimeoutHost.running, false);
  assert.deepEqual(await mockTimeoutHost.run('"never run"', {}, 30000, stop.signal), { aborted: true });
  const { inspectWechatSendPointAsync } = require("./wechat_window_driver.cjs");
  assert.equal(await inspectWechatSendPointAsync({}, (script, env, options) => {
    assert.equal(env.XIAOXI_WECHAT_INSPECT_ONLY, "1");
    assert.equal(env.XIAOXI_INSPECT_SEND_POINT, "1");
    assert.equal(options.ensure, false, "visibility checks never raise a window");
    assert.match(script, /Test-WechatSendPointOwner \$point \$hWnd/u);
    // Parse without running the window probe. Compile only its declarations and
    // bind to the exact native class used by the send-point functions.
    const type = script.indexOf("public static class Win32WechatWindow {");
    const declarations = script.slice(script.lastIndexOf('Add-Type @"', type), script.indexOf('\n"@', type) + 3);
    const check = `$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [Text.Encoding]::UTF8
[void][ScriptBlock]::Create([Console]::In.ReadToEnd())
${declarations}
foreach ($name in "WindowFromPoint","GetAncestor","GetWindowThreadProcessId","GetDpiForWindow") {
  if (-not [Win32WechatWindow].GetMethod($name)) { throw $name }
}`;
    const compiled = spawnSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(check, "utf16le").toString("base64")],
      { input: script, encoding: "utf8", timeout: 30000, windowsHide: true });
    assert.equal(compiled.status, 0, compiled.stderr);
    return { ok: true, sendPointVisible: true };
  }), true);
  console.log("powershell host self-check passed");
}

main().catch((error) => { console.error(error); process.exit(1); });
