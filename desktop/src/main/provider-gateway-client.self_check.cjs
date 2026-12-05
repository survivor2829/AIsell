const assert = require("node:assert/strict");

const { createProviderGatewayClient, withBodyLength } = require("./provider-gateway-client.cjs");

// 算力: a finished video's report survives a lost connection, a restart and a file error, and is delivered once.
async function settlementCheck(expiresAt) {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { withBillingJob } = require("./provider-gateway-client.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-billing-"));
  const billingOutboxDir = path.join(root, "billing-outbox");
  let mode = "offline", login = "a", calls = [], settled = [];
  const left = () => fs.readdirSync(billingOutboxDir).filter((name) => name.endsWith(".json")).length;
  const until = async (done, message) => { for (let wait = 0; wait < 200 && !done(); wait += 1) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(done(), message); };
  const make = (directory = billingOutboxDir) => createProviderGatewayClient({
    config: { enabled: true, origin: "https://gateway.test" }, licenseStore: { readCode: () => "signed-license" },
    appId: "com.aihuoke.desktop.test", channel: "test", version: "1.3.90", installId: "12345678-1234-1234-1234-123456789012",
    billingOutboxDir: directory, billingAccount: () => login, billingRetryMs: [5],
    requestImpl: async (request) => {
      if (request.url.endsWith("/billing/settle")) {
        if (mode === "offline") throw new Error("offline");
        const body = JSON.parse(request.body);
        if (mode === "refuse-first" && !settled.length) { settled.push(body); return { status: 400, body: "{}" }; }
        settled.push(body);
        return { status: 200, body: JSON.stringify({ ok: true, known: true }) };
      }
      calls.push(request);
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, service: "provider-gateway", schema: 1, token: "gateway-session-token-abcdefghijklmnopqrstuvwxyz",
        expiresAt, capabilities: {}, upstream_timeout_seconds: 180, runtime_revision: "r1" }) };
    }
  });
  const post = async (client, job) => {
    await withBillingJob(job, "product_video", () => client.fetch("https://gateway.test/v1/provider-gateway/apimart/videos/generations", { method: "POST", body: "{}" }));
    return calls.at(-1).headers["X-Xiaoxi-Billing-Job"];
  };
  try {
    const first = make();
    const run = await post(first, "pv:1");
    assert.match(run, /^pv:1\.[0-9a-f]{12}$/u);
    assert.equal(calls.at(-1).headers["X-Xiaoxi-Billing-Protocol"], "2");
    assert.equal(await post(first, "pv:1"), run, "one run until the video ends");
    // The services report from inside the video's own scope.
    await withBillingJob("pv:1", "product_video", async () => first.settleBillingJob("pv:1", "succeeded"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(left(), 1, "reporting opens no new run");
    const redo = await post(first, "pv:1");
    assert.notEqual(redo, run, "a redo is its own run, even while the first report waits for the network");
    const unseen = await post(first, "pv:2");
    await first.close();
    // After a restart: the saved report goes out by itself, and the run that ended unseen can be found and reported.
    mode = "online";
    const second = make();
    assert.deepEqual(second.unsettledBillingJobs().sort(), ["pv:1", "pv:2"]);
    assert.equal(await post(second, "pv:1"), redo, "an unfinished run goes on");
    await until(() => settled.length === 1, "the waiting report is sent with the first request");
    second.settleBillingJob("pv:2", "succeeded");
    second.settleBillingJob("pv:1", "failed");
    await until(() => left() === 0, "everything is delivered");
    assert.deepEqual(settled.map((item) => `${item.jobId} ${item.outcome}`).sort(), [`${run} succeeded`, `${redo} failed`, `${unseen} succeeded`].sort());
    // Another login never takes over this login's report.
    mode = "offline"; settled = [];
    const mine = await post(second, "pv:3");
    second.settleBillingJob("pv:3", "succeeded");
    login = "b"; mode = "online";
    await post(second, "pv:4");
    second.settleBillingJob("pv:4", "succeeded");
    await until(() => settled.length === 1, "the other login sends its own");
    assert.notEqual(settled[0].jobId, mine);
    assert.equal(left(), 1, "kept for the login it belongs to");
    await second.close();
    // A report the gateway refuses does not hold up the next one; a write error does not lose one.
    login = "a"; mode = "offline"; settled = [];
    const third = make();
    await post(third, "pv:5");
    const rename = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error("locked"), { code: "EPERM" }); };
    try { third.settleBillingJob("pv:5", "succeeded"); } finally { fs.renameSync = rename; }
    mode = "refuse-first";
    await until(() => settled.length === 2, "the second report is sent after the refused one");
    await third.close();
    const none = make("");
    assert.equal(await post(none, "pv:6"), undefined, "nowhere to keep reports: charged at once as before");
    await none.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function main() {
  const calls = [];
  const futureExpiry = new Date(Date.now() + 86400000).toISOString();
  const client = createProviderGatewayClient({
    config: {
      enabled: true,
      origin: "https://gateway.test",
      caPem: "test-ca"
    },
    licenseStore: { readCode: () => "signed-license" },
    appId: "com.aihuoke.desktop.test",
    channel: "test",
    version: "1.1.19",
    buildId: "build-test",
    installId: "12345678-1234-1234-1234-123456789012",
    requestImpl: async (request) => {
      calls.push(request);
      if (request.url.endsWith("/health")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            service: "provider-gateway",
            schema: 1,
            runtime_revision: "gateway-test-r1",
            upstream_timeout_seconds: 180
          })
        };
      }
      if (request.url.endsWith("/session")) {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ok: true,
            schema: 1,
            token: "gateway-session-token-abcdefghijklmnopqrstuvwxyz",
            expiresAt: futureExpiry,
            capabilities: { deepseek: true, apimart: false }
          })
        };
      }
      return { status: 200, headers: { "content-type": "application/json" }, body: "{}" };
    }
  });
  const first = client.initialize();
  const second = client.initialize();
  assert.equal(first, second, "concurrent initialization must share one request");
  assert.equal((await first).ready, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[1].method, "POST");
  assert.equal(JSON.parse(calls[1].body).licenseCode, "signed-license");
  assert.equal(client.isReady(), true);
  assert.equal(client.isEnabled(), true);
  assert.equal(client.url("/deepseek/chat/completions"), "https://gateway.test/v1/provider-gateway/deepseek/chat/completions");
  assert.deepEqual(client.status(), {
    enabled: true,
    ready: true,
    expiresAt: futureExpiry,
    capabilities: { deepseek: true, apimart: false },
    code: ""
  });
  assert.equal(JSON.stringify(client.status()).includes("gateway-session-token"), false);
  assert.deepEqual(client.requestHeaders(), {
    Authorization: "Bearer gateway-session-token-abcdefghijklmnopqrstuvwxyz"
  });
  assert.equal(withBodyLength({ "Content-Type": "application/json" }, "{}")['Content-Length'], "2");
  assert.equal(withBodyLength({ "content-length": "9" }, "{}")['content-length'], "9");

  const response = await client.fetch(client.url("/deepseek/chat/completions"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(response.ok, true);
  assert.deepEqual(await response.json(), {});
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers.Authorization, "Bearer gateway-session-token-abcdefghijklmnopqrstuvwxyz");
  assert.equal(calls[2].headers["content-type"], "application/json");

  // 运营发布密钥只能用在文案库发布路由上，并替换掉客户会话
  await client.fetch(client.url("/viral-library/publish"), { method: "POST", operatorToken: "operator-token", headers: { Authorization: "Bearer forged" }, body: "{}" });
  assert.equal(calls[3].headers.Authorization, "Bearer operator-token");
  await assert.rejects(client.fetch(client.url("/deepseek/chat/completions"), { method: "POST", operatorToken: "operator-token", body: "{}" }), { code: "GATEWAY_ROUTE_INVALID" });
  assert.equal(calls.length, 4);
  await client.fetch(client.url("/viral-library/remove"), { method: "POST", operatorToken: "operator-token", body: "{}" });
  assert.equal(calls[4].headers.Authorization, "Bearer operator-token");

  const missing = createProviderGatewayClient({
    config: { enabled: true, origin: "https://gateway.test" },
    licenseStore: { readCode: () => { throw Object.assign(new Error("required"), { code: "license_required" }); } },
    appId: "com.aihuoke.desktop.test",
    channel: "test",
    version: "1.1.19",
    buildId: "build-test",
    installId: "12345678-1234-1234-1234-123456789012",
    requestImpl: async () => { throw new Error("must not request without a license"); }
  });
  assert.equal((await missing.initialize()).code, "GATEWAY_LICENSE_REQUIRED");
  assert.equal(missing.isReady(), false);

  const staleCalls = [];
  let rejectCapabilities = true;
  const sessionTokens = [];
  const stale = createProviderGatewayClient({
    config: { enabled: true, origin: "https://gateway.test" },
    licenseStore: { readCode: () => "signed-license" },
    appId: "com.aihuoke.desktop.test",
    channel: "test",
    version: "1.1.19",
    buildId: "build-test",
    installId: "12345678-1234-1234-1234-123456789012",
    requestImpl: async (request) => {
      staleCalls.push(request);
      if (request.url.endsWith('/capabilities')) return rejectCapabilities
        ? {status: 401, body: JSON.stringify({error: 'session_required'})}
        : {status: 200, body: JSON.stringify({ok: true, capabilities: {volcengine_ark: true, volcengine_tts: false, volcengine_asr: true}})};
      if (request.url.endsWith('/session')) {
        const token = 'gateway-session-token-abcdefghijklmnopqrstuvwxyz-' + sessionTokens.length;
        sessionTokens.push(token);
        return {status: 200, body: JSON.stringify({ok: true, token, expiresAt: futureExpiry,
          capabilities: {prompt_library: true, volcengine_ark: true, volcengine_asr: sessionTokens.length > 1}})};
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ok: true,
          service: "provider-gateway",
          schema: 1,
          runtime_revision: "old-gateway-r1",
          upstream_timeout_seconds: 60
        })
      };
    }
  });
  assert.equal((await stale.initialize()).ready, true);
  assert.equal(staleCalls.length, 2, '兼容网关按能力使用，超时元数据不阻断授权');
  assert.equal(stale.status().capabilities.volcengine_asr, false);
  const fs = require('node:fs'), path = require('node:path');
  const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gateway-worker-'));
  const worker = path.join(dataDir, 'probe.cjs');
  fs.writeFileSync(worker, `
    const send = obj => console.log(JSON.stringify(obj));
    send({type:'ready', service:'content-engine', protocol_version:1});
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method} = JSON.parse(line);
      send({id,ok:true,result:{items:[],pid:process.pid,token:process.env.XIAOXI_PROVIDER_GATEWAY_TOKEN,
        asr:process.env.XIAOXI_VOLCENGINE_ASR_GATEWAY_ENABLED}});
      if (method === 'shutdown') process.exit(0);
    });
  `);
  let engine;
  const supports = key => stale.status().capabilities[key] === true;
  const session = require('./content-provider-session.cjs').createContentProviderSession({
    gateway: stale, config: {origin:'https://gateway.test'}, model:'fixture', billingAccount:()=> 'fixture',
    supports, engineSupports:key => supports(key) && supports('prompt_library'), getController:()=>engine,
  });
  engine = require('./content-engine-sidecar.cjs').createContentEngineSidecar({ runtimePath:process.execPath,
    runtimeArgs:[worker], dataDir, getProviderEnvironment:session.environment });
  try {
    const first = await engine.listTasks();
    assert.equal(first.token, sessionTokens[0]);
    assert.equal(first.asr, undefined);
    await session.beforeWork(['volcengine_asr']);
    const second = await engine.listTasks();
    assert.notEqual(second.pid, first.pid);
    assert.equal(second.token, sessionTokens[1]);
    assert.equal(second.asr, '1');
  } finally {
    await engine.dispose();
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
  assert.equal(staleCalls.filter(call => call.url.endsWith('/session')).length, 2);
  assert.equal(stale.token(), sessionTokens[1]);
  rejectCapabilities = false;
  await stale.initialize({verify: true});
  assert.equal(stale.status().capabilities.volcengine_tts, false);
  assert.equal(stale.status().capabilities.volcengine_asr, true);
  assert.equal(staleCalls.filter(call => call.url.endsWith('/session')).length, 2, '有效会话不应每次重建');
  await stale.close();

  await client.close();
  await settlementCheck(futureExpiry);
  console.log("provider-gateway-client self-check passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
