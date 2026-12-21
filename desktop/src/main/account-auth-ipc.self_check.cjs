const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { registerAccountAuthIpc } = require("./account-auth-ipc.cjs");

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, fn) { handlers.set(channel, fn); },
    invoke(channel, payload) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler ${channel}`);
      return fn({}, payload);
    }
  };
}

function createFakeSpawn({ respondWith, onCall }) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.resume = () => {};
    let stdinData = "";
    child.stdin = new EventEmitter();
    child.stdin.end = (chunk) => {
      if (chunk) stdinData += chunk;
      onCall?.({ command, args, options, stdinData });
      queueMicrotask(() => {
        if (respondWith.stdout) child.stdout.emit("data", respondWith.stdout);
        child.emit("close", respondWith.code ?? 0);
      });
    };
    child.kill = () => {};
    return child;
  };
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-account-auth-ipc-"));
  const fakeKeyPath = path.join(tmpDir, "fake_ed25519");
  fs.writeFileSync(fakeKeyPath, "placeholder-not-a-real-key");

  try {
    // 1. account:admin-list populates selfRow.balance from billingBalance() when omitted by pre-upgrade gateway,
    // and preserves selfRow.balance when already returned by an upgraded gateway.
    {
      const ipcMain = createFakeIpcMain();
      let balanceCalls = 0;
      const gatewayClient = {
        isEnabled: () => true,
        adminUnlocked: () => true,
        origin: () => "https://115.159.88.100",
        billingBalance: async () => { balanceCalls += 1; return { balance: 97000 }; },
        adminRequest: async () => ({
          ok: true,
          role: "admin",
          selfId: 7,
          accounts: [
            { id: 7, phone: "13800000007", isAdmin: true, parentId: null },
            { id: 8, phone: "13800000008", isAdmin: true, parentId: null }
          ]
        })
      };
      registerAccountAuthIpc({
        ipcMain,
        accountStore: { status: () => ({ authorized: true, isAdmin: true }) },
        licenseStore: { status: () => ({ authorized: false }) },
        gatewayClient
      });
      const listed = await ipcMain.invoke("account:admin-list");
      assert.equal(listed.ok, true);
      assert.equal(balanceCalls, 1);
      assert.equal(listed.accounts[0].balance, 97000);
      assert.equal(listed.accounts[1].balance, undefined);
    }

    {
      const ipcMain = createFakeIpcMain();
      let balanceCalls = 0;
      const gatewayClient = {
        isEnabled: () => true,
        adminUnlocked: () => true,
        billingBalance: async () => { balanceCalls += 1; return { balance: 97000 }; },
        adminRequest: async () => ({
          ok: true,
          role: "admin",
          selfId: 7,
          accounts: [{ id: 7, phone: "13800000007", isAdmin: true, parentId: null, balance: 123456 }]
        })
      };
      registerAccountAuthIpc({
        ipcMain,
        accountStore: { status: () => ({ authorized: true, isAdmin: true }) },
        licenseStore: { status: () => ({ authorized: false }) },
        gatewayClient
      });
      const listed = await ipcMain.invoke("account:admin-list");
      assert.equal(listed.accounts[0].balance, 123456);
      assert.equal(balanceCalls, 0);
    }

    // 2. Direct gateway recharge succeeds without spawning SSH.
    {
      const ipcMain = createFakeIpcMain();
      let spawnCalls = 0;
      registerAccountAuthIpc({
        ipcMain,
        accountStore: { status: () => ({ authorized: true, isAdmin: true }) },
        licenseStore: { status: () => ({ authorized: false }) },
        gatewayClient: {
          isEnabled: () => true,
          adminUnlocked: () => true,
          origin: () => "https://115.159.88.100",
          adminRequest: async () => ({ ok: true, balance: 50097000 })
        },
        spawnProcess: createFakeSpawn({ respondWith: { stdout: "{}" }, onCall: () => { spawnCalls += 1; } }),
        sshKeyPath: fakeKeyPath
      });
      const res = await ipcMain.invoke("account:admin-action", { id: 7, action: "recharge", points: 50000000, note: "测试", requestId: "req-1" });
      assert.deepEqual(res, { ok: true, balance: 50097000 });
      assert.equal(spawnCalls, 0);
    }

    // 3. Pre-upgrade gateway returning cannot_change_self on selfId falls back to loopback SSH recharge.
    {
      const ipcMain = createFakeIpcMain();
      const recorded = [];
      registerAccountAuthIpc({
        ipcMain,
        accountStore: { status: () => ({ authorized: true, isAdmin: true }) },
        licenseStore: { status: () => ({ authorized: false }) },
        gatewayClient: {
          isEnabled: () => true,
          adminUnlocked: () => true,
          origin: () => "https://115.159.88.100",
          adminRequest: async (method, route) => {
            if (method === "GET" && route === "/accounts") {
              return { ok: true, role: "admin", selfId: 7, accounts: [{ id: 7, isAdmin: true, parentId: null }] };
            }
            return { ok: false, error: "cannot_change_self" };
          }
        },
        spawnProcess: createFakeSpawn({
          respondWith: { code: 0, stdout: JSON.stringify({ ok: true, balance: 50097000 }) },
          onCall: (info) => recorded.push(info)
        }),
        sshKeyPath: fakeKeyPath
      });
      const res = await ipcMain.invoke("account:admin-action", { id: 7, action: "recharge", points: 50000000, note: "自充", requestId: "req-2" });
      assert.deepEqual(res, { ok: true, balance: 50097000 });
      assert.equal(recorded.length, 1);
      assert.ok(recorded[0].args.includes("ubuntu@115.159.88.100"));
      assert.ok(recorded[0].args.at(-1).includes("http://127.0.0.1:8081/api/accounts/7/recharge"));
      assert.deepEqual(JSON.parse(recorded[0].stdinData), { points: 50000000, note: "自充", requestId: "req-2" });
    }

    // 4. Another admin (id !== selfId) returning admin_protected MUST NOT trigger loopback fallback.
    {
      const ipcMain = createFakeIpcMain();
      let spawnCalls = 0;
      registerAccountAuthIpc({
        ipcMain,
        accountStore: { status: () => ({ authorized: true, isAdmin: true }) },
        licenseStore: { status: () => ({ authorized: false }) },
        gatewayClient: {
          isEnabled: () => true,
          adminUnlocked: () => true,
          origin: () => "https://115.159.88.100",
          adminRequest: async (method, route) => {
            if (method === "GET" && route === "/accounts") {
              return { ok: true, role: "admin", selfId: 7, accounts: [{ id: 7, isAdmin: true }, { id: 8, isAdmin: true }] };
            }
            return { ok: false, error: "admin_protected" };
          }
        },
        spawnProcess: createFakeSpawn({ respondWith: { stdout: "{}" }, onCall: () => { spawnCalls += 1; } }),
        sshKeyPath: fakeKeyPath
      });
      const res = await ipcMain.invoke("account:admin-action", { id: 8, action: "recharge", points: 10000, note: "越权", requestId: "req-3" });
      assert.equal(spawnCalls, 0);
      assert.deepEqual(res, { ok: false, error: "管理员账号不能在这里修改，请到网页后台操作。" });
    }

    console.log("account-auth-ipc self_check passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
