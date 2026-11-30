const assert = require("node:assert/strict");

const { createProviderGatewayClient, withBodyLength } = require("./provider-gateway-client.cjs");

// 算力: a finished video's report survives a lost connection and a restart, and is delivered once.
async function settlementCheck(expiresAt) {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { withBillingJob } = require("./provider-gateway-client.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-billing-"));
  const billingOutboxFile = path.join(dir, "billing-outbox.json");
  let mode = "offline", calls = [], settled = [];
  const make = (file) => createProviderGatewayClient({
    config: { enabled: true, origin: "https://gateway.test" }, licenseStore: { readCode: () => "signed-license" },
    appId: "com.aihuoke.desktop.test", channel: "test", version: "1.3.90", installId: "12345678-1234-1234-1234-123456789012",
    billingOutboxFile: file, settleRetryMs: 1,
    requestImpl: async (request) => {
      if (request.url.endsWith("/billing/settle")) {
        if (mode === "offline") throw new Error("offline");
        settled.push(JSON.parse(request.body));
        return { status: 200, body: JSON.stringify({ ok: true, known: mode !== "other-login" }) };
      }
      calls.push(request);
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, service: "provider-gateway", schema: 1, token: "gateway-session-token-abcdefghijklmnopqrstuvwxyz",
        expiresAt, capabilities: {}, upstream_timeout_seconds: 180, runtime_revision: "r1" }) };
    }
  });
  const post = (client) => withBillingJob("pv:1", "product_video", () => client.fetch("https://gateway.test/v1/provider-gateway/apimart/videos/generations", { method: "POST", body: "{}" }));
  try {
    const first = make(billingOutboxFile);
    await post(first);
    assert.deepEqual([calls.at(-1).headers["X-Xiaoxi-Billing-Job"], calls.at(-1).headers["X-Xiaoxi-Billing-Protocol"]], ["pv:1", "2"]);
    assert.equal(await first.settleBillingJob("pv:1", "succeeded"), null, "offline: kept");
    await first.close();
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(billingOutboxFile, "utf8"))), ["pv:1"]);
    mode = "other-login";
    const second = make(billingOutboxFile);
    await second.settleBillingJob("pv:2", "succeeded");
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(billingOutboxFile, "utf8"))).sort(), ["pv:1", "pv:2"], "kept for the login it belongs to");
    await second.close();
    mode = "online"; settled = [];
    const third = make(billingOutboxFile);
    await post(third);
    for (let wait = 0; wait < 100 && Object.keys(JSON.parse(fs.readFileSync(billingOutboxFile, "utf8"))).length; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(settled.map((item) => [item.jobId, item.outcome, item.durable]).sort(), [["pv:1", "succeeded", true], ["pv:2", "succeeded", true]], "sent after the restart, once each");
    assert.deepEqual(JSON.parse(fs.readFileSync(billingOutboxFile, "utf8")), {});
    await third.close();
    const none = make("");
    await post(none);
    assert.equal(calls.at(-1).headers["X-Xiaoxi-Billing-Protocol"], undefined, "no file to keep reports in: charged at once as before");
    await none.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
      if (request.url.endsWith('/session')) return {status: 200, body: JSON.stringify({ok: true,
        token: 'gateway-session-token-abcdefghijklmnopqrstuvwxyz', expiresAt: futureExpiry,
        capabilities: {volcengine_ark: true, volcengine_asr: false}})};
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
  assert.equal((await stale.initialize({verify: true})).ready, true, '服务重启清除会话后，付费请求前通过元数据接口续期');
  assert.equal(staleCalls.filter(call => call.url.endsWith('/session')).length, 2);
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
