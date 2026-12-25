const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { candidateWechatRoots, capture: captureRaw, captureKeyFromWxKeyDll, decryptSqlcipher4Raw, findAccount, findWechatExecutable, findWechatExecutableDetails, findWechatRoot, inspectWechatRootDiscovery, prepareWechatLogin, resolveHelper, runningWeixinProcesses, status, sync } = require("./contact_sync_cli.cjs");
// Each case below exercises one capture path; reusing a key saved by an earlier case is covered
// on its own, so it is off unless a case asks for it.
const capture = (baseDir, options = {}) => captureRaw(baseDir, { reuseSavedKey: false, ...options });

const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-contact-sync-"));
const syncDir = path.join(root, "contact_sync");
const activeTouchDir = path.join(root, "active_touch");
const wechatRoot = path.join(root, "WeChat");
const accountDir = path.join(wechatRoot, "account-a");
const xwechatRoot = path.join(root, "xwechat_files");
const xwechatAccountDir = path.join(xwechatRoot, "wxid_latest_abcd");
const helperPath = path.join(root, "fake_helper.cjs");
const keyToolPath = path.join(root, "fake_key_tool.cjs");
const dumpToolPath = path.join(root, "fake_dump_tool.cjs");
const CAPTURE_SUCCESS_TIMEOUT_MS = 3_000;

function encryptSqlcipher4Like(inputPath, outputPath, keyHex) {
  const pageSize = 4096;
  const reserveSize = 80;
  const salt = Buffer.from("0102030405060708090a0b0c0d0e0f10", "hex");
  const key = Buffer.from(keyHex, "hex");
  const macSalt = Buffer.from([...salt].map((byte) => byte ^ 0x3a));
  const macKey = crypto.pbkdf2Sync(key, macSalt, 2, 32, "sha512");
  const input = fs.readFileSync(inputPath);
  const pages = Math.ceil(input.length / pageSize);
  const output = [];

  for (let index = 0; index < pages; index += 1) {
    let page = input.subarray(index * pageSize, Math.min((index + 1) * pageSize, input.length));
    if (page.length < pageSize) page = Buffer.concat([page, Buffer.alloc(pageSize - page.length)]);
    const iv = crypto.randomBytes(16);
    const plain = index === 0 ? page.subarray(16, pageSize - reserveSize) : page.subarray(0, pageSize - reserveSize);
    const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const body = index === 0 ? Buffer.concat([salt, encrypted, iv]) : Buffer.concat([encrypted, iv]);
    const hmacBody = index === 0 ? Buffer.concat([encrypted, iv]) : body;
    const pageNo = Buffer.alloc(4);
    pageNo.writeUInt32LE(index + 1, 0);
    const digest = crypto.createHmac("sha512", macKey).update(hmacBody).update(pageNo).digest();
    output.push(Buffer.concat([body, digest]));
  }

  fs.writeFileSync(outputPath, Buffer.concat(output));
}

function runBuiltInHelper(helper, args) {
  const isPython = path.extname(helper.helperPath).toLowerCase() === ".py";
  return spawnSync(isPython ? helper.pythonPath : helper.helperPath, isPython ? [helper.helperPath, ...args] : args, {
    encoding: "utf8",
    windowsHide: true
  });
}

try {
  assert.equal(candidateWechatRoots().includes(path.join(os.homedir(), "xwechat_files")), true, "new WeChat default data root must be auto-detected");
  assert.equal(candidateWechatRoots().includes(path.join(os.homedir(), "Documents", "xwechat_files")), true, "Documents xwechat_files must be auto-detected");
  if (process.platform === "win32") assert.equal(candidateWechatRoots().includes("C:\\xwechat_files"), true, "drive-root xwechat_files must be auto-detected");

  const configuredBase = path.join(root, "自定义 微信数据");
  const configuredRoot = path.join(configuredBase, "xwechat_files");
  const configuredAccount = path.join(configuredRoot, "wxid_customer_demo");
  const configuredAppData = path.join(root, "AppData", "Roaming");
  fs.mkdirSync(path.join(configuredAccount, "db_storage", "contact"), { recursive: true });
  fs.mkdirSync(path.join(configuredRoot, "all_users", "login", "wxid_customer"), { recursive: true });
  fs.mkdirSync(path.join(configuredAppData, "Tencent", "xwechat", "config"), { recursive: true });
  fs.writeFileSync(path.join(configuredAccount, "db_storage", "contact", "contact.db"), "encrypted", "utf8");
  fs.writeFileSync(path.join(configuredRoot, "all_users", "login", "wxid_customer", "key_info.db"), "key-window", "utf8");
  fs.writeFileSync(path.join(configuredAppData, "Tencent", "xwechat", "config", "customer.ini"), `data_dir=${configuredBase}\n`, "utf8");
  assert.equal(findWechatRoot({ appDataDir: configuredAppData, processProvider: () => [] }), configuredRoot, "WeChat's own config must locate a custom Chinese data directory");
  assert.equal(findWechatRoot({ wechatRoot: path.join(root, "stale-missing-root"), appDataDir: configuredAppData, processProvider: () => [] }), configuredRoot, "a missing saved path must not hide WeChat's current configured data root");
  assert.equal(findWechatRoot({ wechatRoot: configuredBase }), configuredRoot, "manual selection may point at the parent containing xwechat_files");
  const emptyRoot = path.join(root, "empty-xwechat_files");
  fs.mkdirSync(emptyRoot, { recursive: true });
  assert.equal(findWechatRoot({ wechatRoot: emptyRoot }), "", "an existing but empty directory must not be treated as a valid WeChat root");

  assert.deepEqual(
    runningWeixinProcesses({ processProvider: () => [
      { id: 21, commandLine: "--type=wxocr", mainWindowHandle: 1, moduleReady: false },
      { id: 42, path: "D:\\微信\\Weixin\\Weixin.exe", commandLine: "--scene=desktop", moduleReady: true }
    ] }).map((row) => row.id),
    [42],
    "wx_key capture must target the desktop main process even when a child process owns a visible window"
  );
  assert.equal(runningWeixinProcesses({ processProvider: () => [{ id: 42, path: "D:\\微信\\Weixin\\Weixin.exe", commandLine: "--scene=desktop", moduleReady: true }] })[0].path, "D:\\微信\\Weixin\\Weixin.exe", "Chinese executable paths must remain intact");
  const registryWechatExe = path.join(root, "自定义微信", "Weixin.exe");
  fs.mkdirSync(path.dirname(registryWechatExe), { recursive: true });
  fs.writeFileSync(registryWechatExe, "test", "utf8");
  assert.equal(findWechatExecutable({
    processProvider: () => [],
    commonWechatExeCandidates: [],
    installedExecutableProvider: () => [registryWechatExe]
  }), registryWechatExe, "the Windows uninstall registry must provide a custom Weixin install path when WeChat is closed");
  assert.deepEqual(findWechatExecutableDetails({
    wechatExePath: path.join(root, "missing", "Weixin.exe"),
    processProvider: () => [{ id: 42, path: "", commandLine: "--scene=desktop" }],
    commonWechatExeCandidates: [],
    installedExecutableProvider: () => [registryWechatExe]
  }).diagnostics, {
    configured_exists: false,
    running_process_count: 1,
    running_path_available: false,
    common_candidate_found: false,
    registry_checked: true,
    registry_candidate_found: true,
    resolved_source: "registry"
  }, "executable discovery diagnostics must explain the selected source without exposing a path");
  const missingExecutableCapture = capture(path.join(root, "missing-executable-state"), {
    activeTouchDir,
    restartWechat: true,
    wechatExePath: path.join(root, "missing", "Weixin.exe"),
    commonWechatExeCandidates: [],
    installedExecutableProvider: () => [registryWechatExe],
    processProvider: () => [{ id: 42, path: "", commandLine: "--scene=desktop" }],
    loginFlowDriver: () => ({
      ok: false,
      reason: "wechat_executable_not_found",
      discoveryProcessCount: 1,
      discoveryProcessPathAvailable: false,
      discoveryInputExists: true,
      discoveryCandidateAvailable: false
    }),
    wxKeyReader: () => ""
  });
  assert.equal(missingExecutableCapture.blocked_reason, "wechat_executable_not_found");
  assert.equal(missingExecutableCapture.state.wechat_exe_candidate_available, true);
  assert.equal(missingExecutableCapture.state.wechat_exe_prepare_candidate_available, false);
  assert.equal(missingExecutableCapture.state.wechat_exe_prepare_input_exists, true);
  assert.equal(missingExecutableCapture.state.wechat_exe_configured_exists, false);
  assert.equal(missingExecutableCapture.state.wechat_exe_running_process_count, 1);
  assert.equal(missingExecutableCapture.state.wechat_exe_running_path_available, false);
  assert.equal(missingExecutableCapture.state.wechat_exe_registry_candidate_found, true);
  assert.equal(missingExecutableCapture.state.wechat_exe_registry_checked, true);
  assert.equal(missingExecutableCapture.state.wechat_exe_discovery_mode, "registry");
  assert.deepEqual(prepareWechatLogin({ loginFlowDriver: () => ({ ok: true, restarted: true }) }), { ok: true, restarted: true });
  assert.deepEqual(prepareWechatLogin({ loginFlowDriver: () => ({ ok: false, reason: "wechat_start_failed" }) }), {
    ok: false,
    reason: "wechat_start_failed"
  });

  const wxKeyHex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
  const fakeWxKeyHelper = path.join(root, "fake-wx-key-helper.cjs");
  const fakeWxKeyDll = path.join(root, "fake-wx-key.dll");
  fs.writeFileSync(fakeWxKeyDll, "contract-only", "utf8");
  fs.writeFileSync(fakeWxKeyHelper, `const assert = require("node:assert"); assert.equal(process.argv[2], "wx-key"); if (process.argv.includes("--exe")) { assert.equal(process.argv[process.argv.indexOf("--exe") + 1], "C:\\\\Weixin.exe"); assert.equal(process.argv.includes("--pid"), false); } console.log(JSON.stringify({ ok: true, key: "${wxKeyHex}" }));`, "utf8");
  assert.equal(captureKeyFromWxKeyDll({
    selfContainedHelperPath: fakeWxKeyHelper,
    wxKeyDllPath: fakeWxKeyDll,
    wxKeyProbePath: "",
    pythonPath: ""
  }, {}, [{ id: 123 }], 1000), wxKeyHex, "self-contained helper must not require Python");
  assert.equal(captureKeyFromWxKeyDll({
    selfContainedHelperPath: fakeWxKeyHelper,
    wxKeyDllPath: fakeWxKeyDll,
    wxKeyProbePath: "",
    pythonPath: ""
  }, { launchWechatExe: "C:\\Weixin.exe" }, [{ id: 123 }], 1000), wxKeyHex, "helper-owned launch must use --exe without attaching to an already-running PID");

  const fakeFailingWxKeyHelper = path.join(root, "fake-failing-wx-key-helper.cjs");
  fs.writeFileSync(fakeFailingWxKeyHelper, `console.log(JSON.stringify({ ok: false, stage: "dll_load_failed", error: "missing native dependency" })); process.exitCode = 2;`, "utf8");
  let failedWxKeyResult;
  assert.equal(captureKeyFromWxKeyDll({
    selfContainedHelperPath: fakeFailingWxKeyHelper,
    wxKeyDllPath: fakeWxKeyDll,
    wxKeyProbePath: "",
    pythonPath: ""
  }, { onWxKeyResult: (result) => { failedWxKeyResult = result; } }, [{ id: 123 }], 1000), "");
  assert.deepEqual(failedWxKeyResult, { status: 2, stage: "dll_load_failed", error: "missing native dependency" }, "wx-key helper failure must remain visible in state diagnostics");

  assert.equal(sync(syncDir, { wechatRoot: emptyRoot, activeTouchDir }).blocked_reason, "wechat_root_not_found");

  fs.mkdirSync(accountDir, { recursive: true });
  fs.writeFileSync(path.join(accountDir, "contact.db"), "encrypted", "utf8");
  assert.equal(sync(syncDir, { wechatRoot, activeTouchDir }).blocked_reason, "key_info_not_found");

  fs.writeFileSync(path.join(accountDir, "key_info.db"), "key-window", "utf8");
  assert.equal(
    sync(syncDir, {
      wechatRoot,
      activeTouchDir,
      helperPath: path.join(root, "missing-helper.exe")
    }).blocked_reason,
    "decrypt_helper_missing"
  );

  fs.writeFileSync(helperPath, "process.stderr.write('SECRET_KEY'); process.exit(2);", "utf8");
  const failed = sync(syncDir, { wechatRoot, activeTouchDir, helperPath });
  assert.equal(failed.blocked_reason, "decrypt_failed");
  assert.equal(JSON.stringify(failed).includes("SECRET_KEY"), false);

fs.writeFileSync(
    helperPath,
    `
const fs = require("node:fs");
const out = process.argv[process.argv.indexOf("--out") + 1];
fs.writeFileSync(out, JSON.stringify([
  { username: "wxid_1", remark: "王总", nick_name: "老王", local_type: 1 },
  { username: "room_1", remark: "物业群", local_type: 4 },
  { username: "gh_1", nick_name: "公众号", local_type: 1, verify_flag: 8 },
  { username: "openim_1", nick_name: "企业微信联系人", local_type: 1 },
  { username: "wxid_cache", nick_name: "缓存客户", local_type: 0 },
  { username: "wxid_history", nick_name: "历史缓存", local_type: 3 },
  { username: "wxid_2", alias: "li-manager", nick_name: "李经理", local_type: 1 }
]), "utf8");
`,
    "utf8"
  );
  const ok = sync(syncDir, { wechatRoot, activeTouchDir, helperPath });
  assert.equal(ok.ok, true);
  assert.equal(ok.contacts.length, 2);
  assert.equal(ok.contacts[0].name, "王总");
  assert.equal(ok.contacts[0].nickname, "老王");
  assert.equal(ok.contacts[0].wxid, "wxid_1");
  assert.equal(ok.contacts[0].wechatId, "");
  assert.equal(ok.contacts[0].source, "wechat-silent-sync");
  assert.equal(ok.contacts[1].id, "wxid_2");
  assert.equal(ok.contacts[1].name, "李经理");
  assert.equal(ok.contacts[1].wechatId, "li-manager");
  assert.equal(JSON.parse(fs.readFileSync(path.join(activeTouchDir, "contacts.json"), "utf8")).length, 2);

  const xwechatContactDir = path.join(xwechatAccountDir, "db_storage", "contact");
  fs.mkdirSync(xwechatContactDir, { recursive: true });
  fs.mkdirSync(path.join(xwechatRoot, "all_users", "login", "wxid_latest"), { recursive: true });
  fs.writeFileSync(path.join(xwechatContactDir, "contact.db"), "encrypted", "utf8");
  fs.writeFileSync(path.join(xwechatRoot, "all_users", "login", "wxid_latest", "key_info.db"), "key-window", "utf8");
  fs.writeFileSync(
    helperPath,
    `
const fs = require("node:fs");
const contactDb = process.argv[process.argv.indexOf("--contact-db") + 1];
const keyInfo = process.argv[process.argv.indexOf("--key-info") + 1];
if (!contactDb.includes("db_storage") || !keyInfo.includes("all_users")) process.exit(4);
const out = process.argv[process.argv.indexOf("--out") + 1];
fs.writeFileSync(out, JSON.stringify([{ username: "wxid_x", remark: "新版目录客户", local_type: 1 }]), "utf8");
`,
    "utf8"
  );
  const xwechatOk = sync(syncDir, { wechatRoot: xwechatRoot, activeTouchDir, helperPath });
  assert.equal(xwechatOk.ok, true);
  assert.equal(xwechatOk.contacts.length, 1);
  assert.equal(xwechatOk.contacts[0].name, "新版目录客户");
  assert.equal(xwechatOk.state.account_name, "wxid_latest_abcd");
  assert.equal(xwechatOk.contacts[0].wechatAccountId, "wxid_latest_abcd");

  fs.writeFileSync(path.join(activeTouchDir, "contacts.json"), JSON.stringify(xwechatOk.contacts.map(({ wechatAccountId, ...contact }) => contact)), "utf8");
  const hydrated = status(syncDir, { activeTouchDir });
  assert.equal(hydrated.contacts[0].wechatAccountId, "wxid_latest_abcd");

  const builtIn = resolveHelper(__dirname);
  if (builtIn.helperConfigured) {
    const helperSelfCheck = runBuiltInHelper(builtIn, ["self-check"]);
    assert.equal(helperSelfCheck.status, 0, helperSelfCheck.stderr);
    const helperSelfCheckPayload = JSON.parse(helperSelfCheck.stdout);
    assert.equal(helperSelfCheckPayload.ok, true);
    assert.equal(helperSelfCheckPayload.memory_key_patterns, 2, "helper must recognize standalone and salt-suffixed WeChat 4.x memory keys");
    assert.equal(helperSelfCheckPayload.wx_key_lifecycle, "hook-resume-poll-cleanup", "helper must install the hook before WeChat login can continue");
    const wxKeyHelp = runBuiltInHelper(builtIn, ["wx-key", "--help"]);
    assert.equal(wxKeyHelp.status, 0, wxKeyHelp.stderr);
    assert.equal(wxKeyHelp.stdout.includes("--exe"), true, "wx-key helper must own WeChat launch so login cannot beat hook setup");
    const wxKeyContract = runBuiltInHelper(builtIn, ["wx-key", "--dll", path.join(root, "missing-wx-key.dll"), "--pid", "123", "--timeout", "1"]);
    assert.equal(wxKeyContract.status, 2);
    assert.equal(JSON.parse(wxKeyContract.stdout).stage, "dll_missing", "helper must dispatch the packaged wx-key command");
    const contactDb = path.join(accountDir, "contact.db");
    fs.rmSync(contactDb, { force: true });
    const createDb = spawnSync(
      builtIn.pythonPath,
      [
        "-c",
        `
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE contact (username TEXT, alias TEXT, remark TEXT, nick_name TEXT, type INTEGER, verify_flag INTEGER, chat_room_type INTEGER, delete_flag INTEGER, deleted_at TEXT)")
con.executemany("INSERT INTO contact VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
  ("wxid_3", "alias_3", "赵总", "老赵", 1, 0, 0, 0, None),
  ("wxid_4", "", "", "公众号", 1, 8, 0, 0, None),
  ("wxid_5", "", "已删", "删除", 1, 0, 0, 0, "2026-01-01"),
  ("123@chatroom", "", "群", "群", 1, 0, 1, 0, None),
  ("wxid_cache", "", "", "缓存", 0, 0, 0, 0, None),
  ("wxid_history", "", "", "历史缓存", 3, 0, 0, 0, None)
])
con.commit()
con.close()
`,
        contactDb
      ],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(createDb.status, 0, createDb.stderr);

    const viaBuiltIn = sync(syncDir, {
      wechatRoot,
      activeTouchDir,
      helperPath: builtIn.helperPath,
      pythonPath: builtIn.pythonPath
    });
    assert.equal(viaBuiltIn.ok, true);
    assert.equal(viaBuiltIn.contacts.length, 1);
    assert.equal(viaBuiltIn.contacts[0].id, "wxid_3");
    assert.equal(viaBuiltIn.contacts[0].name, "赵总");
    assert.equal(viaBuiltIn.contacts[0].wechatId, "alias_3");

    const rawKeyHex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const plainContactDb = path.join(root, "plain-contact.db");
    fs.copyFileSync(contactDb, plainContactDb);
    const encryptedDb = path.join(root, "encrypted-contact.db");
    const decryptedDb = path.join(root, "decrypted-contact.db");
    encryptSqlcipher4Like(contactDb, encryptedDb, rawKeyHex);
    assert.equal(decryptSqlcipher4Raw(encryptedDb, decryptedDb, rawKeyHex), true);
    assert.equal(fs.readFileSync(decryptedDb).subarray(0, 16).toString("binary"), "SQLite format 3\0");
    assert.equal(fs.statSync(decryptedDb).size % 4096, 0);
    fs.copyFileSync(encryptedDb, contactDb);
    const copiedDecryptedDb = path.join(root, "copied-decrypted-contact.db");
    assert.equal(decryptSqlcipher4Raw(contactDb, copiedDecryptedDb, rawKeyHex), true);

    const capturedWithoutExternalDump = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath: path.join(root, "missing-dump-tool.exe"),
      wxKeyProbePath: path.join(root, "missing-wx-key-probe.py"),
      pythonPath: builtIn.pythonPath,
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      processProvider: () => [{ id: 123, path: "C:\\Weixin.exe" }],
      keyInfoReader: () => ({ keyHex: rawKeyHex, observed: true }),
      decryptedContactReader: () => [{ username: "wxid_3", alias: "alias_3", remark: "赵总", nick_name: "老赵", local_type: 1 }]
    });
    assert.equal(capturedWithoutExternalDump.ok, true, JSON.stringify(capturedWithoutExternalDump));
    assert.equal(capturedWithoutExternalDump.contacts.length, 1);

    const firstLoginRoot = path.join(root, "first-login", "xwechat_files");
    const currentAccountDir = path.join(firstLoginRoot, "wxid_current_demo");
    const otherAccountDir = path.join(firstLoginRoot, "wxid_other_demo");
    const currentContactDir = path.join(currentAccountDir, "db_storage", "contact");
    const otherContactDir = path.join(otherAccountDir, "db_storage", "contact");
    const currentContactDb = path.join(currentContactDir, "contact.db");
    const otherContactDb = path.join(otherContactDir, "contact.db");
    const otherEncryptedDb = path.join(root, "other-encrypted-contact.db");
    const otherKeyHex = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
    fs.mkdirSync(firstLoginRoot, { recursive: true });
    encryptSqlcipher4Like(plainContactDb, otherEncryptedDb, otherKeyHex);
    let firstLoginHookCalls = 0;
    const capturedOnFirstLogin = capture(syncDir, {
      wechatRoot: firstLoginRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath: path.join(root, "missing-dump-tool.exe"),
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      restartWechat: true,
      loginFlowDriver: () => ({ ok: true, restarted: true, wechatExePath: "D:\\微信\\Weixin\\Weixin.exe" }),
      processProvider: () => [{ id: 123, path: path.join(root, "IsolatedRoot", "WeixinDir", "Weixin.exe"), commandLine: "--scene=desktop", moduleReady: true }],
      wxKeyReader: () => {
        firstLoginHookCalls += 1;
        fs.mkdirSync(currentContactDir, { recursive: true });
        fs.mkdirSync(otherContactDir, { recursive: true });
        spawn(process.execPath, ["-e", `
          const fs = require("node:fs");
          setTimeout(() => {
            fs.copyFileSync(process.env.XIAOXI_SOURCE_CURRENT, process.env.XIAOXI_TARGET_CURRENT);
            fs.copyFileSync(process.env.XIAOXI_SOURCE_OTHER, process.env.XIAOXI_TARGET_OTHER);
            const now = Date.now() / 1000;
            fs.utimesSync(process.env.XIAOXI_TARGET_CURRENT, now - 10, now - 10);
            fs.utimesSync(process.env.XIAOXI_TARGET_OTHER, now, now);
          }, 75);
        `], {
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            XIAOXI_SOURCE_CURRENT: encryptedDb,
            XIAOXI_TARGET_CURRENT: currentContactDb,
            XIAOXI_SOURCE_OTHER: otherEncryptedDb,
            XIAOXI_TARGET_OTHER: otherContactDb
          }
        });
        return rawKeyHex;
      },
      decryptedContactReader: () => [{ username: "wxid_first", remark: "首次登录客户", local_type: 1 }]
    });
    assert.equal(capturedOnFirstLogin.ok, true, JSON.stringify(capturedOnFirstLogin));
    assert.equal(firstLoginHookCalls, 1, "the login hook must start before contact.db exists");
    assert.equal(capturedOnFirstLogin.state.account_name, "wxid_current_demo", "the captured key must remain available until a new-format contact.db appears and be checked across every account");

    const memoryAccountCalls = [];
    const capturedFromNonLatestMemoryAccount = capture(syncDir, {
      wechatRoot: firstLoginRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath: path.join(root, "missing-dump-tool.exe"),
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      restartWechat: true,
      loginFlowDriver: () => ({ ok: true, restarted: true }),
      processProvider: () => [{ id: 123, path: path.join(root, "IsolatedRoot", "WeixinDir", "Weixin.exe"), commandLine: "--scene=desktop", moduleReady: true }],
      keyInfoReader: () => ({ observed: false, keyHex: "" }),
      wxKeyReader: () => ({ keyHex: "", stage: "hook_status_1", error: "missed", status: 1 }),
      memoryKeyReader: (candidateDb) => {
        memoryAccountCalls.push(candidateDb);
        return candidateDb === currentContactDb ? rawKeyHex : "";
      },
      decryptedContactReader: () => [{ username: "wxid_memory", remark: "内存回退客户", local_type: 1 }]
    });
    assert.equal(capturedFromNonLatestMemoryAccount.ok, true, JSON.stringify(capturedFromNonLatestMemoryAccount));
    assert.equal(memoryAccountCalls[0], otherContactDb, "the newer stale account must be tried first in this regression setup");
    assert.equal(memoryAccountCalls.includes(currentContactDb), true, "memory fallback must try every account database");
    assert.equal(capturedFromNonLatestMemoryAccount.state.account_name, "wxid_current_demo");
    fs.copyFileSync(plainContactDb, contactDb);

    fs.writeFileSync(
      keyToolPath,
      `console.log('${rawKeyHex}');`,
      "utf8"
    );
    fs.writeFileSync(
      dumpToolPath,
      `
const fs = require("node:fs");
const input = process.argv[process.argv.indexOf("-f") + 1];
const output = process.argv[process.argv.indexOf("-o") + 1];
fs.copyFileSync(input, output);
`,
      "utf8"
    );
    let loginFlowPrepared = false;
    const capturedFromKeyInfo = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      restartWechat: true,
      loginFlowDriver: () => {
        loginFlowPrepared = true;
        return { ok: true, restarted: true };
      },
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      wxKeyProbePath: path.join(root, "missing-wx-key-probe.py"),
      pythonPath: builtIn.pythonPath,
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      processProvider: () => [],
      keyInfoReader: () => ({
        keyHex: rawKeyHex,
        observed: true
      })
    });
    assert.equal(capturedFromKeyInfo.ok, true);
    assert.equal(loginFlowPrepared, true);
    assert.equal(capturedFromKeyInfo.state.last_stage, "captured_and_synced");
    assert.equal(capturedFromKeyInfo.contacts.length, 1);

    // The verified key was kept (DPAPI), so the next sync of the same logged-in account needs
    // no key capture and no WeChat restart.
    if (process.platform === "win32") {
      assert.equal(fs.existsSync(path.join(syncDir, "wechat-db-key.bin")), true);
      const reuseCalls = [];
      const reused = capture(syncDir, {
        wechatRoot, activeTouchDir, dumpToolPath, pythonPath: builtIn.pythonPath, restartWechat: true, reuseSavedKey: true,
        keyToolPath: path.join(root, "missing-key-tool.exe"), timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS, pollIntervalMs: 10,
        processProvider: () => [{ id: 123, path: "Weixin.exe" }],
        loginFlowDriver: () => { reuseCalls.push("restart"); return { ok: true, restarted: true }; },
        keyInfoReader: () => { reuseCalls.push("key-info"); return { observed: true, keyHex: "" }; },
        memoryKeyReader: () => { reuseCalls.push("memory"); return ""; },
        wxKeyReader: () => { reuseCalls.push("wx-key"); return ""; }
      });
      assert.equal(reused.ok, true);
      assert.equal(reused.keyReused, true);
      assert.equal(reused.state.last_stage, "captured_and_synced");
      assert.deepEqual(reuseCalls, [], "a reusable key restarts nothing and captures nothing");
      fs.rmSync(path.join(syncDir, "wechat-db-key.bin"));
    }

    const captureOrder = [];
    const capturedFromMemory = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      pythonPath: builtIn.pythonPath,
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      processProvider: () => [{ id: 123, path: "Weixin.exe" }],
      keyInfoReader: () => {
        captureOrder.push("key-info");
        return { observed: true, keyHex: "" };
      },
      memoryKeyReader: () => {
        captureOrder.push("memory");
        return rawKeyHex;
      },
      wxKeyReader: () => {
        captureOrder.push("wx-key");
        return rawKeyHex;
      }
    });
    assert.equal(capturedFromMemory.ok, true);
    assert.deepEqual(captureOrder, ["key-info", "memory"]);
    assert.equal(capturedFromMemory.state.last_stage, "captured_and_synced");
    assert.equal(capturedFromMemory.contacts.length, 1);

    const fallbackOrder = [];
    const capturedFromWxKeyFallback = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      pythonPath: builtIn.pythonPath,
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      processProvider: () => [{ id: 123, path: "Weixin.exe" }],
      keyInfoReader: () => {
        fallbackOrder.push("key-info");
        return { observed: true, keyHex: "" };
      },
      memoryKeyReader: () => {
        fallbackOrder.push("memory");
        return "";
      },
      wxKeyReader: () => {
        fallbackOrder.push("wx-key");
        return rawKeyHex;
      }
    });
    assert.equal(capturedFromWxKeyFallback.ok, true);
    assert.deepEqual(fallbackOrder, ["key-info", "memory", "wx-key"]);

    const restartCaptureOrder = [];
    let restartPreparation;
    let restartHookOptions;
    const capturedDuringRestart = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      pythonPath: builtIn.pythonPath,
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      restartWechat: true,
      commonWechatExeCandidates: [],
      installedExecutableProvider: () => [registryWechatExe],
      loginFlowDriver: (options) => {
        restartPreparation = options;
        return { ok: true, restarted: true, wechatExePath: "C:\\Weixin.exe" };
      },
      processProvider: () => [],
      keyInfoReader: () => {
        restartCaptureOrder.push("key-info");
        return { observed: true, keyHex: "" };
      },
      memoryKeyReader: () => {
        restartCaptureOrder.push("memory");
        return "";
      },
      wxKeyReader: (hookOptions) => {
        restartCaptureOrder.push("wx-key");
        restartHookOptions = hookOptions;
        return rawKeyHex;
      }
    });
    assert.equal(capturedDuringRestart.ok, true);
    assert.deepEqual(restartCaptureOrder, ["wx-key"]);
    assert.equal(Boolean(restartPreparation.stopOnly), true, "restart capture must stop WeChat without starting login before hook setup");
    assert.equal(restartPreparation.wechatExePath, registryWechatExe, "restart capture must pass the registry-discovered Weixin executable to the login flow");
    assert.equal(restartHookOptions.launchWechatExe, "C:\\Weixin.exe", "wx-key helper must launch WeChat and install hook before login continues");

    let processChecks = 0;
    let moduleHookCalls = 0;
    const moduleFallbackCalls = [];
    const capturedWithHelperOwnedModuleWait = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      pythonPath: builtIn.pythonPath,
      timeoutMs: 3_000,
      pollIntervalMs: 5,
      restartWechat: true,
      loginFlowDriver: () => {
        processChecks = 0; // measure post-restart polling checks before invoking wxKeyReader
        return { ok: true, restarted: true, wechatExePath: "D:\\微信\\Weixin\\Weixin.exe" };
      },
      processProvider: () => {
        processChecks += 1;
        return [{ id: 123, path: "D:\\微信\\Weixin\\Weixin.exe", commandLine: "--scene=desktop", moduleReady: false }];
      },
      keyInfoReader: () => {
        moduleFallbackCalls.push("key-info");
        return { observed: true, keyHex: "" };
      },
      memoryKeyReader: () => {
        moduleFallbackCalls.push("memory");
        return "";
      },
      wxKeyReader: (hookOptions) => {
        moduleHookCalls += 1;
        assert.equal(hookOptions.launchWechatExe, "D:\\微信\\Weixin\\Weixin.exe");
        return rawKeyHex;
      }
    });
    assert.equal(capturedWithHelperOwnedModuleWait.ok, true);
    assert.equal(processChecks, 1, "restart capture must delegate module waiting to the helper without a pre-hook polling delay");
    assert.equal(moduleHookCalls, 1);
    assert.deepEqual(moduleFallbackCalls, [], "fallback readers must not run before the helper-owned hook attempt");

    let retryHookCalls = 0;
    const retryFallbackCalls = [];
    const retryAttemptOrder = [];
    const capturedAfterInitRetry = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      pythonPath: builtIn.pythonPath,
      timeoutMs: 10000,
      pollIntervalMs: 5,
      restartWechat: true,
      loginFlowDriver: () => ({ ok: true, restarted: true, wechatExePath: "D:\\微信\\Weixin\\Weixin.exe" }),
      processProvider: () => [{ id: 123, path: path.join(root, "IsolatedRoot", "WeixinDir", "Weixin.exe"), commandLine: "--scene=desktop", moduleReady: true }],
      keyInfoReader: () => {
        retryAttemptOrder.push("key-info");
        retryFallbackCalls.push("key-info");
        return { observed: true, keyHex: "" };
      },
      memoryKeyReader: () => {
        retryAttemptOrder.push("memory");
        retryFallbackCalls.push("memory");
        return "";
      },
      wxKeyReader: () => {
        retryHookCalls += 1;
        retryAttemptOrder.push(`hook-${retryHookCalls}`);
        return retryHookCalls === 1
          ? { keyHex: "", stage: "init_failed", error: "Weixin.dll not ready", status: 1 }
          : { keyHex: rawKeyHex, stage: "captured", error: "", status: 0 };
      }
    });
    assert.equal(capturedAfterInitRetry.ok, true);
    assert.equal(retryHookCalls, 2, "a transient hook initialization failure must be retried");
    assert.deepEqual(retryAttemptOrder.slice(0, 2), ["hook-1", "hook-2"], "fallback readers must not run before the hook initialization retry");
    assert.ok(retryFallbackCalls.every((source) => ["key-info", "memory"].includes(source)));

    const timeoutWithoutKeyInfo = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      dumpToolPath,
      pythonPath: builtIn.pythonPath,
      timeoutMs: 30,
      pollIntervalMs: 5,
      processProvider: () => [{ id: 123, path: path.join(root, "IsolatedRoot", "WeixinDir", "Weixin.exe"), commandLine: "--scene=desktop", moduleReady: true }],
      keyInfoReader: () => ({ observed: false, keyHex: "" }),
      memoryKeyReader: () => "",
      wxKeyReader: () => ({ keyHex: "", stage: "dll_missing", error: "", status: 2 })
    });
    assert.equal(timeoutWithoutKeyInfo.ok, false);
    assert.equal(timeoutWithoutKeyInfo.error, "微信 hook 未捕获到密钥（dll_missing），内存回退也未匹配到可用密钥", "timeout diagnostics must preserve both hook and memory fallback failures");
    assert.equal(timeoutWithoutKeyInfo.state.last_stage, "capture_timeout_wx_hook_then_memory");

    const hookOnlyTimeout = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      contactHelperPath: path.join(root, "missing-contact-helper.exe"),
      memoryKeyProbePath: path.join(root, "missing-memory-probe.py"),
      pythonPath: "",
      keyInfoReader: () => ({ observed: false, keyHex: "" }),
      wxKeyReader: () => ({ keyHex: "", stage: "hook_status_1", error: "waiting", status: 1 }),
      timeoutMs: 30,
      pollIntervalMs: 5,
      processProvider: () => [{ id: 123, path: "D:\\微信\\Weixin\\Weixin.exe", commandLine: "--scene=desktop", moduleReady: true }]
    });
    assert.equal(hookOnlyTimeout.error, "已安装微信登录期 hook，但登录窗口期内未捕获到可用密钥");

    const captured = capture(syncDir, {
      wechatRoot,
      activeTouchDir,
      keyToolPath,
      dumpToolPath,
      wxKeyProbePath: path.join(root, "missing-wx-key-probe.py"),
      pythonPath: builtIn.pythonPath,
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      processProvider: () => [{ id: 123, path: "Weixin.exe" }]
    });
    assert.equal(captured.ok, true);
    assert.equal(captured.state.last_stage, "captured_and_synced");
    assert.equal(captured.contacts.length, 1);
  }

  // Field 2026-11-14: a customer account with a custom WeChat ID (folder "<username>_<4 hex>", no
  // "wxid_") synced but showed 「微信用户」 with no avatar: the own row was looked up with the suffix.
  {
    const { currentWechatIdentity } = require("../../src/main/contact-sync-ipc.cjs");
    const contacts = [
      { id: "friend_1", nickname: "朋友", avatarUrl: "https://example.invalid/friend.png" },
      { id: "custom_id9", nickname: "本人昵称", avatarUrl: "https://example.invalid/me.png" }
    ];
    const custom = currentWechatIdentity({ account_name: "custom_id9_ab12" }, {}, contacts);
    assert.deepEqual([custom.nickname, custom.avatar_url, custom.own_contact_found, custom.folder_kind],
      ["本人昵称", "https://example.invalid/me.png", true, "custom"], "a custom WeChat ID account finds its own row");
    const wxid = currentWechatIdentity({ account_name: "wxid_abc123_cd34" }, {},
      [{ id: "wxid_abc123", nickname: "wxid本人", avatarUrl: "https://example.invalid/w.png" }]);
    assert.deepEqual([wxid.nickname, wxid.own_contact_found, wxid.folder_kind], ["wxid本人", true, "wxid"], "wxid accounts unchanged");
    const missing = currentWechatIdentity({ account_name: "custom_id9_ab12" }, {}, [{ id: "friend_1", nickname: "朋友" }]);
    assert.deepEqual([missing.nickname, missing.own_contact_found], ["微信用户", false], "no own row still falls back, and says so");
    // Another synced account may list this one as a friend under its own remark: never use that row.
    const otherList = currentWechatIdentity({ account_name: "custom_id9_ab12" }, {},
      [{ id: "custom_id9", nickname: "别人给的备注", wechatAccountId: "wxid_other_ee11" }]);
    assert.deepEqual([otherList.nickname, otherList.own_contact_found], ["微信用户", false], "the own row comes only from this account's list");
    assert.equal(currentWechatIdentity({ account_name: "WeChat Files" }, {}, []).folder_kind, "other", "a 3.x root is not reported as a custom ID");

    // The login key of a custom WeChat ID account lives under all_users/login/<username>.
    const customRoot = path.join(root, "custom-id-root");
    const accountDir = path.join(customRoot, "custom_id9_ab12");
    fs.mkdirSync(path.join(accountDir, "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(accountDir, "db_storage", "contact", "contact.db"), "db");
    fs.mkdirSync(path.join(customRoot, "all_users", "login", "custom_id9"), { recursive: true });
    fs.writeFileSync(path.join(customRoot, "all_users", "login", "custom_id9", "key_info.db"), "key");
    const found = findAccount(customRoot);
    assert.equal(found.accountName, "custom_id9_ab12");
    assert.equal(found.hasKey, true, "a custom WeChat ID account's login key is found");
    // A wxid folder without the suffix keeps its login key, as before this change.
    const oldRoot = path.join(root, "wxid-no-suffix-root");
    fs.mkdirSync(path.join(oldRoot, "wxid_old", "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(oldRoot, "wxid_old", "db_storage", "contact", "contact.db"), "db");
    fs.mkdirSync(path.join(oldRoot, "all_users", "login", "wxid_old"), { recursive: true });
    fs.writeFileSync(path.join(oldRoot, "all_users", "login", "wxid_old", "key_info.db"), "key");
    assert.equal(findAccount(oldRoot).hasKey, true, "a wxid folder without a suffix still finds its login key");
  }

  // Field 2026-12-08 (微信 4.2.1.11): redirected Documents / MyDocument:, non-.ini global_config,
  // drive-scan fallback, and fast-fail once wx_key is captured when xwechat_files is missing.
  {
    const redirectedDocs = path.join(root, "RedirectedDocs");
    const redirectedRoot = path.join(redirectedDocs, "WeChatData", "xwechat_files");
    const redirectedAccount = path.join(redirectedRoot, "wxid_redirected_1234");
    fs.mkdirSync(path.join(redirectedAccount, "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(redirectedAccount, "db_storage", "contact", "contact.db"), "encrypted", "utf8");

    const iniAppData = path.join(root, "IniMyDocAppData", "Roaming");
    fs.mkdirSync(path.join(iniAppData, "Tencent", "xwechat", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(iniAppData, "Tencent", "xwechat", "config", "custom.ini"),
      "data_dir=MyDocument:\\WeChatData\n",
      "utf8"
    );
    assert.equal(
      findWechatRoot({ appDataDir: iniAppData, documentsDir: redirectedDocs, registryWechatRoots: [], driveRoots: [], processProvider: () => [] }),
      redirectedRoot,
      "MyDocument: in xwechat config .ini must expand to the redirected Windows Documents directory"
    );

    const regDocsRoot = path.join(redirectedDocs, "xwechat_files");
    const regAccount = path.join(regDocsRoot, "wxid_reg_5678");
    fs.mkdirSync(path.join(regAccount, "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(regAccount, "db_storage", "contact", "contact.db"), "encrypted", "utf8");
    const emptyAppData = path.join(root, "EmptyAppData", "Roaming");
    assert.equal(
      findWechatRoot({
        appDataDir: emptyAppData,
        documentsDir: redirectedDocs,
        registryWechatRoots: ["MyDocument:"],
        driveRoots: [],
        processProvider: () => []
      }),
      regDocsRoot,
      "registry FileSavePath MyDocument: must resolve through the redirected Documents directory"
    );

    const gcRoot = path.join(root, "CustomDriveStore", "xwechat_files");
    fs.mkdirSync(path.join(gcRoot, "wxid_gc_9999", "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(gcRoot, "wxid_gc_9999", "db_storage", "contact", "contact.db"), "encrypted", "utf8");
    const gcAppData = path.join(root, "GlobalConfigAppData", "Roaming");
    fs.mkdirSync(path.join(gcAppData, "Tencent", "xwechat", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(gcAppData, "Tencent", "xwechat", "config", "global_config"),
      Buffer.concat([
        Buffer.from([0x0a, 0x20, 0x00]),
        Buffer.from(`${gcRoot}\\all_users\\login\u0000`, "utf8"),
        Buffer.from("\u0000extra", "utf16le")
      ])
    );
    assert.equal(
      findWechatRoot({ appDataDir: gcAppData, documentsDir: path.join(root, "NoDocs"), registryWechatRoots: [], driveRoots: [], processProvider: () => [] }),
      gcRoot,
      "non-.ini global_config must recover xwechat_files even with trailing subpath/binary bytes"
    );

    const gcUtf16Root = path.join(root, "Utf16Store", "xwechat_files");
    fs.mkdirSync(path.join(gcUtf16Root, "wxid_u16_0001", "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(gcUtf16Root, "wxid_u16_0001", "db_storage", "contact", "contact.db"), "encrypted", "utf8");
    const gcUtf16AppData = path.join(root, "GlobalConfigUtf16AppData", "Roaming");
    fs.mkdirSync(path.join(gcUtf16AppData, "Tencent", "xwechat", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(gcUtf16AppData, "Tencent", "xwechat", "config", "global_config"),
      Buffer.from(`prefix\u0000${gcUtf16Root}\u0000suffix`, "utf16le")
    );
    assert.equal(
      findWechatRoot({ appDataDir: gcUtf16AppData, documentsDir: path.join(root, "NoDocs"), registryWechatRoots: [], driveRoots: [], processProvider: () => [] }),
      gcUtf16Root,
      "non-.ini global_config UTF-16LE paths must also be detected"
    );

    const scanOnlyRoot = path.join(root, "DeepCustomFolder", "xwechat_files");
    fs.mkdirSync(path.join(scanOnlyRoot, "wxid_scan_1111", "db_storage", "contact"), { recursive: true });
    fs.writeFileSync(path.join(scanOnlyRoot, "wxid_scan_1111", "db_storage", "contact", "contact.db"), "encrypted", "utf8");
    const scanDiscovery = inspectWechatRootDiscovery({
      appDataDir: emptyAppData,
      documentsDir: path.join(root, "NoDocs"),
      registryWechatRoots: [],
      driveRoots: [],
      driveScanRoots: [scanOnlyRoot],
      allowDriveScan: true,
      processProvider: () => []
    });
    assert.equal(scanDiscovery.root, scanOnlyRoot, "allowDriveScan fallback must find custom nested xwechat_files");
    assert.equal(scanDiscovery.discoveryMode, "drive_scan");

    const fastFailDir = path.join(root, "fast-fail-post-key-state");
    const startedAt = Date.now();
    const fastFailResult = capture(fastFailDir, {
      activeTouchDir,
      appDataDir: emptyAppData,
      documentsDir: path.join(root, "NoDocs"),
      registryWechatRoots: [],
      driveRoots: [],
      driveScanRoots: [],
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      contactHelperPath: path.join(root, "missing-helper.exe"),
      memoryKeyProbePath: path.join(root, "missing-memory-probe.py"),
      pythonPath: "",
      dumpToolPath,
      timeoutMs: 10000,
      postKeyRootTimeoutMs: 120,
      pollIntervalMs: 20,
      processProvider: () => [{ id: 123, path: path.join(root, "IsolatedRoot", "WeixinDir", "Weixin.exe"), commandLine: "--scene=desktop", moduleReady: true }],
      keyInfoReader: () => ({ observed: false, keyHex: "" }),
      memoryKeyReader: () => "",
      wxKeyReader: () => ({ keyHex: wxKeyHex, stage: "captured", error: "", status: 0 })
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(fastFailResult.blocked_reason, "wechat_root_not_found");
    assert.equal(fastFailResult.state.wx_hook_stage, "captured");
    assert.ok(fastFailResult.state.post_key_wait_ms >= 100, "post_key_wait_ms must record post-key wait");
    assert.ok(elapsedMs < 3000, `capture must fail fast after key capture when root is missing (took ${elapsedMs}ms vs 10000ms timeout)`);
  }

  // Batch 2 regressions: restartWechat keeps running process path & weixin_dll_timeout falls back to memory reader.
  {
    const batch2DumpTool = path.join(root, "batch2-fake-dump.cjs");
    fs.writeFileSync(
      batch2DumpTool,
      'const fs = require("node:fs"); fs.copyFileSync(process.argv[process.argv.indexOf("-f") + 1], process.argv[process.argv.indexOf("-o") + 1]);',
      "utf8"
    );
    const customExe = path.join(root, "CustomDriveWeixin", "Weixin.exe");
    fs.mkdirSync(path.dirname(customExe), { recursive: true });
    fs.writeFileSync(customExe, "", "utf8");
    const customRestartDir = path.join(root, "restart-custom-exe");
    let receivedExe = "";
    const dllTimeoutFallback = capture(customRestartDir, {
      wechatRoot,
      activeTouchDir,
      restartWechat: true,
      wechatExePath: path.join(root, "stale-old-path", "Weixin.exe"),
      commonWechatExeCandidates: [],
      installedExecutableProvider: () => [],
      processProvider: () => [{ id: 555, path: customExe, commandLine: "--scene=desktop", moduleReady: true }],
      dumpToolPath: batch2DumpTool,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      contactHelperPath: path.join(root, "missing-helper.exe"),
      pythonPath: "",
      timeoutMs: CAPTURE_SUCCESS_TIMEOUT_MS,
      pollIntervalMs: 10,
      loginFlowDriver: (opts) => {
        receivedExe = opts.wechatExePath || "";
        return { ok: true, restarted: true, wechatExePath: receivedExe, wechatVersion: "4.2.1.53", hadRunningProcess: true, stopVerified: true, launchDeferred: true };
      },
      keyInfoReader: () => ({ observed: false, keyHex: "" }),
      wxKeyReader: () => ({ keyHex: "", stage: "weixin_dll_timeout", error: "dll wait timeout", status: 1 }),
      memoryKeyReader: () => wxKeyHex,
      decryptedContactReader: () => [{ username: "wxid_fb", nick_name: "回退同步测试" }]
    });
    assert.equal(receivedExe, customExe, "restartWechat must preserve running Weixin process path before closing WeChat");
    assert.equal(dllTimeoutFallback.ok, true, "weixin_dll_timeout must fall back to memory/key_info scan instead of failing immediately");

    const dllTimeoutFinal = capture(path.join(root, "restart-dll-timeout-final"), {
      wechatRoot,
      activeTouchDir,
      restartWechat: true,
      wechatExePath: customExe,
      commonWechatExeCandidates: [],
      installedExecutableProvider: () => [],
      processProvider: () => [{ id: 556, path: customExe, commandLine: "--scene=desktop", moduleReady: true }],
      dumpToolPath: batch2DumpTool,
      keyToolPath: path.join(root, "missing-key-tool.exe"),
      contactHelperPath: path.join(root, "missing-helper.exe"),
      pythonPath: "",
      timeoutMs: 80,
      pollIntervalMs: 10,
      loginFlowDriver: () => ({ ok: true, restarted: true, wechatExePath: customExe, wechatVersion: "4.2.1.53", hadRunningProcess: true, stopVerified: true, launchDeferred: true }),
      wxKeyReader: () => ({ keyHex: "", stage: "weixin_dll_timeout", error: "dll wait timeout", status: 1 }),
      memoryKeyReader: () => "",
      keyInfoReader: () => ({ observed: false, keyHex: "" })
    });
    assert.equal(dllTimeoutFinal.blocked_reason, "weixin_dll_timeout", "when fallback also finds no key, preserve weixin_dll_timeout");
  }

  console.log("contact-sync self-check passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
