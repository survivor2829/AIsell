const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pull, originFrame, closure } = require("./issues-pull.cjs");
const { show, find, completeness, REPLAYS } = require("./issues-show.cjs");
const { replay } = require("./issues-replay.cjs");

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("x")]);
const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002", C = "cccccccc-0000-4000-8000-000000000003";
const evidenceId = "0123456789abcdef0123456789abcdef";

function detail(id, { code = "auto_mix_music_not_audible", module = "content_engine", installId = "11111111-1111-4111-8111-111111111111", version = "1.2.22", updatedAt = 100, evidence = [], ...fields } = {}) {
  return { capsule: { schema: 1, id, module, code, source: "engine", occurrences: 2, createdAt: "2026-10-29T08:00:00.000Z", lastSeenAt: "2026-10-29T08:05:00.000Z",
    message: "背景音乐在大部分口播中听不到", traceback: 'Traceback (most recent call last):\n  File "~\\AppData\\Local\\Programs\\x\\_internal\\content_engine\\creative_render.py", line 1575, in _measure_auto_mix_window_margins\nContentEngineError',
    details: { quiet: [{ captionId: "c2", startMs: 0, endMs: 1000 }], audible: [{ captionId: "c1", startMs: 1000, endMs: 4000 }], musicOnSpanMs: 4000 },
    breadcrumbs: [{ ts: "2026-10-29T08:00:00.000Z", level: "info", module, event: "render.started" }], ...fields },
  client: { installId, version }, evidence, updatedAt, images: Object.fromEntries(evidence.map(item => [item, PNG.toString("base64")])) };
}

(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "issues-pull-"));
  let known;
  const first = { capsules: [detail(A, { evidence: [evidenceId] }), detail(B, { installId: "22222222-2222-4222-8222-222222222222", version: "1.2.21" }),
    detail(C, { code: "personal_wechat_main_window_not_found", module: "active_touch", traceback: "" })],
  feedback: [{ id: "f1", text: "还是卡在60%", status: "pending", context: { module: "content_engine", capsules: [A] }, receivedAt: 1793250000, client: { version: "1.2.22" } },
    { id: "f2", text: "朋友圈不动", status: "pending", context: { module: "active_touch" }, receivedAt: 1793250000, client: { version: "1.2.21" } }], issues: [], versions: [] };
  const result = await pull({ out, now: new Date("2026-10-29T09:00:00Z"), collect: async ({ known: value }) => { known = value; return first; } });
  assert.deepEqual(known, {}, "the first pull asks for everything");
  assert.deepEqual({ capsules: result.capsules, fresh: result.fresh, groups: result.groups }, { capsules: 3, fresh: 3, groups: 2 });
  const clusters = JSON.parse(fs.readFileSync(path.join(out, "clusters.json"), "utf8"));
  const music = clusters.find(group => group.code === "auto_mix_music_not_audible");
  assert.equal(music.installs, 2, "capsules from different computers form one root-cause group");
  assert.equal(music.occurrences, 4);
  assert.deepEqual(music.versions, ["1.2.21", "1.2.22"]);
  assert.equal(music.inLatest, true, "a failure still seen in the newest version is flagged");
  assert.deepEqual(music.feedback.map(item => item.id), ["f1"], "feedback joins the group through its capsule ids");
  assert.match(music.origins[0][0], /^content_engine\/creative_render\.py:1575 _measure_auto_mix_window_margins$/);
  assert.ok(fs.readFileSync(path.join(out, "capsules", A, `${evidenceId}.png`)).equals(PNG), "screenshots arrive as originals");
  assert.ok(!fs.readFileSync(path.join(out, "capsules", A, "capsule.json"), "utf8").includes("images"), "image data is stored once, as files");
  const text = fs.readFileSync(path.join(out, "report.md"), "utf8");
  assert.match(text, /## 离线回放分诊汇总/);
  assert.match(text, /content_engine · auto_mix_music_not_audible/);
  assert.match(text, /影响 2 台电脑/);
  assert.match(text, /未关联现场包的反馈[\s\S]*朋友圈不动/, "feedback without a capsule is still listed");
  assert.ok(fs.existsSync(path.join(out, "reports", "2026-10-29.md")));

  await pull({ out, collect: async ({ known: value }) => {
    known = value;
    return { ...first, capsules: [{ id: A, unchanged: true, updatedAt: 100 }, { id: B, unchanged: true, updatedAt: 100 }, { id: C, unchanged: true, updatedAt: 100 }] };
  } });
  assert.equal(known[A], 100, "later pulls send what is already here");
  assert.deepEqual(known[`${A}:evidence`], [evidenceId], "screenshots already here are not fetched again");
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, "clusters.json"), "utf8")).reduce((sum, group) => sum + group.fresh, 0), 0, "nothing is new the second time");

  const printed = show(find(out, "aaaa"));
  assert.match(printed, /当前规则下会通过/, "a quarter of the speech without music passes today's rule");
  assert.match(printed, /本地源码 desktop\/sidecars\/content-engine\/content_engine\/creative_render\.py/, "the stack is mapped onto local source");
  assert.match(printed, /render\.started/);
  assert.equal(REPLAYS.auto_mix_music_not_audible({ quiet: [{ startMs: 0, endMs: 3000 }], audible: [{ startMs: 3000, endMs: 4000 }], musicOnSpanMs: 4000 }).verdict, "当前规则下仍会失败");
  assert.throws(() => find(out, "ffff"), /issues:pull/);
  assert.deepEqual(originFrame("Error: x\n    at run (C:\\app\\resources\\app\\src\\main\\failure-capsule.cjs:12:5)\n    at node:internal/x:1:1"),
    { file: "src/main/failure-capsule.cjs", line: 12, function: "run" });
  // A WeChat capsule with its flight record: the view lists each step and the
  // verdict names what is missing; the replay reruns the recorded recognition.
  const W = "dddddddd-0000-4000-8000-000000000004";
  const flight = [
    { ts: "2026-10-29T08:00:01.000Z", step: "moments.frame", image: "f1.jpg" },
    { ts: "2026-10-29T08:00:02.000Z", step: "moments.menu_scan", image: "f2.png", lossless: true,
      note: { fn: "Find-MomentsMenuDotsDetailed", viewport: { left: 308, top: 0, width: 804, height: 752 }, avatars: [], menus: [], counts: { components: 0 } } },
    { ts: "2026-10-29T08:00:03.000Z", step: "failure.wx5-r001", image: "f3.jpg",
      note: { reason: "moments_post_not_found", windows: [{ process: "Weixin", title: "朋友圈", width: 974, height: 998, foreground: true }], uia: { type: "Window" } } }];
  const wechat = detail(W, { module: "moments", code: "moments_post_not_found", traceback: "", updatedAt: 200, attachments: ["flight.json", "f1.jpg", "f2.png", "f3.jpg"] });
  wechat.attachments = ["flight.json", "f1.jpg", "f2.png", "f3.jpg"];
  wechat.files = { "flight.json": Buffer.from(JSON.stringify(flight)).toString("base64"), "f1.jpg": "AA==", "f2.png": PNG.toString("base64"), "f3.jpg": "AA==", "../evil.json": "AA==" };
  await pull({ out, collect: async ({ known: value }) => { known = value; return { ...first, capsules: [wechat] }; } });
  assert.ok(fs.existsSync(path.join(out, "capsules", W, "attachments", "f2.png")), "attachments are stored next to the capsule");
  assert.ok(!fs.existsSync(path.join(out, "capsules", "evil.json")), "a hostile attachment name is never written");
  assert.deepEqual(known[`${W}:attachments`], undefined);
  const wechatView = show(find(out, "dddd"));
  assert.match(wechatView, /moments\.menu_scan（可回放） Find-MomentsMenuDotsDetailed → 0 个候选/);
  assert.match(wechatView, /Weixin「朋友圈」974×998（前台），有结构树/);
  assert.match(wechatView, /证据不足：缺可回放的识别记录/, "menu recognition cannot prove why a post was not found");
  const replays = [];
  const replayed = replay(find(out, "dddd"), { runPowerShell: request => { replays.push(...request); return request.map(({ step }) => ({ step, ok: true, output: { menus: [] } })); } });
  assert.equal(replays[0].inputs.viewport.width, 804, "the replay gets the recorded inputs");
  assert.match(replayed.verdict, /全部与现场一致/);
  assert.match(completeness({ module: "moments" }, flight.slice(0, 1), find(out, "dddd")), /证据不足：缺失败那一刻的整屏截图与窗口列表.*识别中间结果/);
  assert.match(completeness({ module: "content_engine", details: {} }, [], out), /缺引擎测量值.*Python 堆栈/);
  assert.match(completeness({ module: "product_detail", breadcrumbs: [{ event: "started" }] }, [], out), /证据不足：缺堆栈或本地服务的输出原文/,
    "steps alone say when a service failed, not why");
  assert.match(completeness({ module: "product_detail", engineStderr: "TimeoutError: browser" }, [], out), /证据完整/);

  const capsuleOf = (installId, version) => ({ capsule: { module: "moments" }, client: { installId, version } });
  const loop = closure([capsuleOf("one", "1.2.22"), capsuleOf("two", "1.2.22"), capsuleOf("two", "1.2.23"), capsuleOf("three", "1.2.22"), capsuleOf("four", "1.2.22")], [
    { installId: "one", version: "1.2.23", taskKind: "interact" }, { installId: "three", version: "1.2.22", taskKind: "interact" },
    { installId: "four", version: "1.2.23", taskKind: "touch" }]);
  assert.deepEqual(loop, { fixed: 1, recurring: 1, waiting: 2 },
    "fixed only by a later version completing the same kind of task; a success on the failing version or another kind proves nothing");
  const engineCapsule = { capsule: { module: "content_engine", where: "task:product_one_click" }, client: { installId: "one", version: "1.2.22" } };
  assert.deepEqual(closure([engineCapsule], [{ installId: "one", version: "1.2.23", module: "content_engine", taskKind: "product_one_click" }]), { fixed: 1, recurring: 0, waiting: 0 },
    "a video failure is closed by a later version completing the same kind of production");
  assert.deepEqual(closure([engineCapsule], [{ installId: "one", version: "1.2.23", module: "content_engine", taskKind: "course_generation" }]), { fixed: 0, recurring: 0, waiting: 1 });
  assert.equal(closure([{ capsule: { module: "renderer" }, client: {} }], []), null, "no success signal exists for this module");
  const { versionHealth } = require("./issues-pull.cjs");
  const fail = (version, install, module = "moments", code = "moments_post_not_found", occurrences = 1) => ({ capsule: { module, code, occurrences }, client: { version, installId: install } });
  const health = versionHealth([fail("1.2.22", "a"), fail("1.2.23", "a", "moments", "moments_post_not_found", 4), fail("1.2.23", "b", "moments", "moments_menu_ambiguous", 2)],
    [{ installId: "a", version: "1.2.22", module: "wechat_workflow", taskKind: "interact", successes: 9 }, { installId: "a", version: "1.2.23", module: "wechat_workflow", taskKind: "interact", successes: 4 }]);
  const moments = health.compare.find(row => row.family === "朋友圈");
  assert.deepEqual({ latest: health.latest, previous: health.previous, failures: moments.latest.failures, successes: moments.latest.successes, worse: moments.worse },
    { latest: "1.2.23", previous: "1.2.22", failures: 6, successes: 4, worse: true }, "60% failing against 10% before marks the newest version worse");
  assert.deepEqual(health.newCodes, ["moments:moments_menu_ambiguous"], "a code never seen before this version is listed");

  // A verified fix is kept as a field replay; a later change to that decision is reported.
  const { keep, verify } = require("./issues-verify.cjs");
  keep(find(out, "dddd"), out, { results: [{ step: "s1", now: [] }] });
  assert.ok(fs.existsSync(path.join(out, "fixtures", W, "attachments", "f2.png")), "a fixture keeps the field frame, outside the repository");
  assert.deepEqual(verify(out, { run: () => ({ results: [{ step: "s1", now: [] }] }) }).failed, []);
  assert.deepEqual(verify(out, { run: () => ({ results: [{ step: "s1", now: [[947, 300]] }] }) }).failed.map(row => row.changed), [["s1"]]);

  // The gateway's keyless APIMart node check heads the report; a dead node is called out.
  const { report } = require("./issues-pull.cjs");
  const now = new Date("2026-11-13T08:00:00Z"), at = now.getTime() / 1000 - 60;
  const dead = report([], [], { now, apimartRoute: { state: "unreachable", checked_at: at, error: "URLError.ConnectionRefusedError" } });
  assert.match(dead, /## ⚠️ 生图通道：APIMart 节点连不上（检查于 2026-11-13 07:59 UTC，URLError\.ConnectionRefusedError）/);
  assert.match(report([], [], { now, apimartRoute: { state: "ok", checked_at: at } }), /- 生图通道：APIMart 节点正常（检查于 2026-11-13 07:59 UTC）/);
  assert.match(report([], [], { now, apimartRoute: { state: "ok", checked_at: at - 3600 } }), /超过 15 分钟没有更新/);
  assert.match(report([], [], { now, apimartRoute: null }), /## ⚠️ 生图通道：服务器本机连不上网关/);
  // 账号用量提醒：暴涨、负数底线、限流各一行；没有异常时只一句。
  const usage = report([], [], { now, usageAlerts: [
    { reason: "spike", todayCny: 120, dailyAverageCny: 5, balanceCny: 300, accountId: 7, phoneTail: "1234" },
    { reason: "debt_floor", debtFloor: true, balanceCny: -50, todayCny: 0, accountId: 8, phoneTail: "" },
    { reason: "rate_limited", rateLimited: 4, todayCny: 0, accountId: 9 }] });
  assert.match(usage, /## ⚠️ 账号用量异常 3 个/);
  assert.match(usage, /账号 7（尾号 1234）：今天用了 120 元，平时一天约 5 元/);
  assert.match(usage, /账号 8：已扣到负数底线（余额 -50 元）/);
  assert.match(usage, /账号 9：今天被限流挡了 4 次/);
  assert.match(report([], [], { now, usageAlerts: [] }), /- 账号用量：没有异常/);
  assert.match(report([], [], { now, usageAlerts: null }), /网关还没有用量提醒/);
  assert.match(report([], [], { now, apimartRoute: { state: "unchecked", checked_at: 0 } }), /还没完成第一次 APIMart 节点检查/);
  assert.match(report([], [], { now, apimartRoute: { state: "degraded", checked_at: at } }), /未知的节点状态 `degraded`/);
  assert.doesNotMatch(report([], [], { now }), /生图通道/, "callers that do not pass a route are unchanged");
  const scenario = { installId: "test", channel: "test", version: "1.4.0", module: "moments", scenario: "open",
    batches: 5, completeBatches: 5, succeeded: 5, failed: 0, unknown: 0, degraded: 0 };
  const scenarioReport = (fields) => report([], [], { now, scenarioHealth: [{ ...scenario, ...fields }] });
  assert.match(scenarioReport({}), /moments:open.*已验证.*降级 0/);
  assert.match(scenarioReport({ batches: 6, degraded: 1 }), /moments:open.*待复验.*降级 1/);
  assert.match(scenarioReport({ batches: 7, failed: 1, degraded: 1 }), /moments:open.*仍失败.*降级 1/);
  const confirmRows = [
    { installId: "verified", channel: "test", version: "1.3.99", currentProof: 1, passes: 5, passBatches: 2, recurrences: 0, inconclusive: 0, deleteUnknown: 5 },
    { installId: "recurred", channel: "test", version: "1.3.99", passes: 5, passBatches: 2, recurrences: 1, inconclusive: 0, deleteUnknown: 0 },
    { installId: "inconclusive", channel: "test", version: "1.3.99", passes: 5, passBatches: 2, recurrences: 0, inconclusive: 1, deleteUnknown: 0 },
    { installId: "single", channel: "test", version: "1.3.99", passes: 5, passBatches: 1, recurrences: 0, inconclusive: 0, deleteUnknown: 0 },
    { installId: "single", channel: "test", version: "1.4.0", passes: 0, passBatches: 0, recurrences: 0, inconclusive: 0, deleteUnknown: 0 },
  ];
  const confirmation = report([], [], { now, cleanupConfirm: confirmRows });
  assert.match(confirmation, /verified.*确认框已验证.*删除结果不明 5/);
  assert.match(confirmation, /recurred.*已复发/);
  assert.match(confirmation, /inconclusive.*待复验.*确认框证据不足 1/);
  assert.match(confirmation, /single.*1\.4\.0.*待复验/);
  assert.doesNotMatch(confirmation, /single.*1\.3\.99.*已验证/);

  // Execute the actual collector against an isolated in-memory API. No network is available to this fixture.
  const python = process.env.XIAOXI_SELF_CHECK_PYTHON || "python";
  const capture = String.raw`
import io, json, sys, urllib.request
payload = json.load(sys.stdin)
class Mock:
    def open(self, request, **kwargs):
        route = request.full_url.split("8081")[1]
        assert route in payload["pages"], route
        page = payload["pages"][route]
        return io.BytesIO(page.encode() if isinstance(page, str) else json.dumps(page).encode())
urllib.request.build_opener = lambda *args: Mock()
sys.stdin = io.StringIO(json.dumps(payload.get("request", {"ticketsOnly": True, "since": 1})))
exec(compile(payload["source"], "collector", "exec"))
`;
  try {
    const sample = detail(A, { details: { foreground_process: "media_container", foreground_title: "private title" } });
    const pages = { "/api/capsules?offset=0": { items: [{ id: A, updatedAt: 20, ...sample.client }], total: 1 },
      ["/api/capsules/" + A]: sample, "/api/health": { scenarioHealth: [] } };
    const result = execFileSync(python, ["-c", capture], { input: JSON.stringify({ source: require("./issues-pull.cjs").COLLECTOR, pages }),
      encoding: "utf8", windowsHide: true });
    assert.match(result, /media_container/);
    assert.ok(!result.includes(sample.client.installId) && !result.includes(A) && !result.includes("private title"));
    // The full pull is sent in pieces (a whole answer in memory took the server down, 2026-12-22) and put together here.
    const { COLLECTOR, collectorReader } = require("./issues-pull.cjs");
    const full = detail(A, { evidence: [evidenceId] });
    delete full.images;
    const lines = execFileSync(python, ["-c", capture], { windowsHide: true, env: { ...process.env, PYTHONUTF8: "1" }, input: JSON.stringify({ source: COLLECTOR, request: { known: { [B]: 7 } }, pages: {
      "/api/capsules?offset=0": { groups: [{ id: "g" }], total: 2, items: [{ id: A, updatedAt: 20, attachments: 1, evidence: [evidenceId] }, { id: B, updatedAt: 7, attachments: 0, evidence: [] }] },
      ["/api/capsules/" + A]: { ...full, attachments: ["f1.jpg"] },
      ["/api/capsules/" + A + "/evidence/" + evidenceId + ".png"]: "picture", ["/api/capsules/" + A + "/attachments/f1.jpg"]: "frame",
      "/api/feedback?offset=0": { items: [{ id: "f1", text: "清理不了" }], total: 1 }, "/api/nicknames": { items: [] },
      "/api/overview": { issues: [1], versions: [2] }, "/api/health": { successes: [], scenarioHealth: [] } } }) });
    const reader = collectorReader();
    for (let at = 0; at < lines.length; at += 7) reader.push(lines.subarray(at, at + 7));
    const pulled = reader.result();
    assert.equal(Buffer.from(pulled.capsules[0].images[evidenceId], "base64").toString(), "picture");
    assert.equal(Buffer.from(pulled.capsules[0].files["f1.jpg"], "base64").toString(), "frame");
    assert.deepEqual(pulled.capsules[1], { id: B, unchanged: true, updatedAt: 7 });
    assert.deepEqual([pulled.groups.length, pulled.feedback[0].text, pulled.issues, pulled.versions], [1, "清理不了", [1], [2]]);
    const cut = collectorReader();
    cut.push(lines.subarray(0, Math.floor(lines.length / 2)));
    assert.throws(() => cut.result(), /incomplete/, "an answer cut short is never taken as complete");

    // Streaming pull writes each capsule/image directly to disk and keeps result() free of base64 blobs.
    const streamOut = fs.mkdtempSync(path.join(os.tmpdir(), "issues-pull-stream-"));
    try {
      const streamedResult = await pull({
        out: streamOut,
        collect: async ({ onCapsule, onFeedback }) => {
          const r = collectorReader({ onCapsule, onFeedback });
          r.push(lines);
          const got = r.result();
          assert.equal(got.capsules[0].images, undefined, "streamed capsule must not retain images in memory");
          assert.equal(got.capsules[0].files, undefined, "streamed capsule must not retain files in memory");
          return got;
        }
      });
      assert.equal(streamedResult.capsules, 1);
      assert.equal(fs.readFileSync(path.join(streamOut, "capsules", A, `${evidenceId}.png`), "utf8"), "picture");
      assert.equal(fs.readFileSync(path.join(streamOut, "capsules", A, "attachments", "f1.jpg"), "utf8"), "frame");
      const savedBefore = fs.readFileSync(path.join(streamOut, "state.json"), "utf8");
      await assert.rejects(() => pull({
        out: streamOut,
        collect: async ({ onCapsule }) => {
          onCapsule(detail(C, { updatedAt: 999 }));
          throw new Error("stream cut short");
        }
      }), /stream cut short/);
      assert.equal(fs.readFileSync(path.join(streamOut, "state.json"), "utf8"), savedBefore, "aborted stream must not commit state.json");
    } finally {
      fs.rmSync(streamOut, { recursive: true, force: true });
    }
  }
  catch (error) { if (error.code !== "ENOENT" && !/not found|Microsoft Store/i.test(String(error.stderr || ""))) throw error; }
  console.log("issues pull: clustering across computers, feedback join, incremental pull, screenshots, report, capsule view and decision replay passed");
})().catch(error => { console.error(error); process.exit(1); });
