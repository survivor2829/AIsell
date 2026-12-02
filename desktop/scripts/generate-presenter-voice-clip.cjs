// One AI employee speaking her own line, lips driven by her designed voice (wan2.6-i2v-flash with audio_url, 720P,
// about ¥0.15 a second), for the login page and the home page (user 2026-12-01: 嘴动就要有声音).
// Usage: npx electron scripts/generate-presenter-voice-clip.cjs --role agent --kind greet|cheer --frame <9:16.jpg> --audio <line.wav> --output <clip.mp4>
// The operation id is written to <clip.mp4>.receipt.json before anything is submitted; running again only polls that
// task and never submits a second paid request. Uses this profile's install id and a single gateway session: another
// install id gets the saved sign-in thrown away, and two sessions from one computer push each other out.
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { app, safeStorage } = require("electron");
const { cloudConfig } = require("../src/main/cloud-config.cjs");
const { createLicenseStore } = require("../src/main/license-auth-ipc.cjs");
const { createAccountStore } = require("../src/main/account-store.cjs");
const { createProviderGatewayClient } = require("../src/main/provider-gateway-client.cjs");

const MODEL = "wan2.6-i2v-flash";
const STAGE = "镜头完全固定不动，背景始终是同一片纯色，不出现任何新的物体、文字或光效；人物的样貌、发型、服装和颜色保持不变；口型与声音同步，动作自然、不夸张，身体保持稳定。";
const HOLDS = "手和手中的物品保持原位，不出现新的物品。";
const EMPTY = "双手空着，不拿任何东西。";
const PROMPTS = {
  greet: (empty) => "画面中的人物看着镜头，面带微笑，自然地开口说话打招呼，表情亲切大方，说话时轻轻点一下头；" + (empty ? EMPTY : HOLDS) + STAGE,
  cheer: (empty) => "画面中的人物看着镜头，开心地笑着说话，说到「加油」时空着的那只手在胸前握拳轻轻一挥，然后自然放下，保持笑容；" + (empty ? EMPTY : HOLDS) + STAGE
};
const ROUTE = "/bailian/api/v1/services/aigc/video-generation/video-synthesis";

const args = {};
for (let index = 2; index < process.argv.length; index += 2) args[process.argv[index].replace(/^--/u, "")] = process.argv[index + 1];
if (!PROMPTS[args.kind] || !args.role || !args.frame || !args.audio || !args.output) throw new Error("--role, --kind greet|cheer, --frame, --audio and --output are required.");
const output = path.resolve(args.output), receiptFile = `${output}.receipt.json`;
const seconds = Math.max(2, Math.ceil(Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", args.audio], { encoding: "utf8" }))));
const userData = path.join(app.getPath("appData"), "xiaoxi-active-touch-test");
app.setPath("userData", userData);
// The app keeps this profile's sign-in fresh; a script talking to the gateway at the same time makes the two trade the
// device token and the loser wipes the saved sign-in (2026-12-01, twice). Electron's lock is per profile: refuse while it is open.
if (!app.requestSingleInstanceLock()) { console.error("AI获客 is open on this profile: close it first, then run this again. Nothing was sent."); process.exit(2); }

function upload(policy, file) {
  const target = new URL(policy.upload_host);
  if (target.protocol !== "https:" || !target.hostname.endsWith(".aliyuncs.com")) throw new Error("upload host refused");
  const key = `${policy.upload_dir.replace(/\/$/u, "")}/${randomUUID()}${path.extname(file)}`;
  const fields = { OSSAccessKeyId: policy.oss_access_key_id, Signature: policy.signature, policy: policy.policy,
    "x-oss-object-acl": policy.x_oss_object_acl || "private", "x-oss-forbid-overwrite": "true", key, success_action_status: "200" };
  const boundary = `----xiaoxi-${randomUUID()}`;
  const body = Buffer.concat([...Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(key)}"\r\nContent-Type: audio/wav\r\n\r\n`), fs.readFileSync(file), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return new Promise((resolve, reject) => {
    const request = https.request(target, { method: "POST", timeout: 180000, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length } }, (result) => {
      result.resume(); result.once("end", () => result.statusCode === 200 ? resolve(`oss://${key}`) : reject(new Error(`upload ${result.statusCode}`)));
    });
    request.once("error", reject); request.once("timeout", () => request.destroy(new Error("upload timeout"))); request.end(body);
  });
}

app.whenReady().then(async () => {
  const config = cloudConfig({ developmentEdition: true });
  const client = createProviderGatewayClient({ config, licenseStore: createLicenseStore({ rootDir: path.join(userData, "data"), safeStorage }),
    accountStore: createAccountStore({ rootDir: path.join(userData, "data"), safeStorage }), appId: config.appId, channel: config.channel,
    version: require("../package.json").version, buildId: "presenter-voice-clip", installId: fs.readFileSync(path.join(userData, "data", "logs", "install-id"), "utf8").trim() });
  await client.initialize({ force: true, verify: true });
  if (!client.status().ready) throw new Error(`Gateway session unavailable (${client.status().code || "unknown"}).`);
  const call = async (route, options = {}) => {
    const response = await client.fetch(client.url(route), { timeoutMs: 120000, maxBytes: 4 << 20, ...options, headers: { Accept: "application/json", "Content-Type": "application/json", ...(options.headers || {}) } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(`gateway ${response.status}: ${body?.message || body?.error?.message || body?.code || "request failed"}`), { status: response.status });
    return body;
  };
  let receipt = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, "utf8")) : null;
  if (!receipt) {
    // The upload is free and comes first; the receipt is on disk before the paid request leaves.
    const policy = (await call(`/bailian/api/v1/uploads?action=getPolicy&model=${MODEL}`)).data;
    const audioUrl = await upload(policy, path.resolve(args.audio));
    receipt = { role: args.role, kind: args.kind, model: MODEL, resolution: "720P", seconds, operationId: `presenter-voice-${args.role}-${args.kind}-${randomUUID()}`, createdAt: new Date().toISOString() };
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
    const image = `data:image/jpeg;base64,${fs.readFileSync(path.resolve(args.frame)).toString("base64")}`;
    const body = { model: MODEL, input: { img_url: image, audio_url: audioUrl, prompt: PROMPTS[args.kind](args.role === "production") },
      parameters: { resolution: "720P", duration: seconds, audio: true, prompt_extend: false } };
    const submitted = await call(ROUTE, { method: "POST", body: JSON.stringify(body),
      headers: { "X-DashScope-Async": "enable", "X-DashScope-OssResourceResolve": "enable", "X-Xiaoxi-Operation-Id": receipt.operationId } });
    receipt.taskId = submitted?.output?.task_id || "";
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
    console.log(`submitted ${receipt.taskId}`);
  }
  if (!receipt.taskId) {
    const replay = await call(`/operations/${receipt.operationId}`);
    receipt.taskId = replay?.output?.task_id || "";
    if (!receipt.taskId) throw new Error("The original request has no task id yet; check again later. No new request was sent.");
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const task = await call(`/bailian/api/v1/tasks/${receipt.taskId}`);
    const status = task?.output?.task_status;
    if (status === "SUCCEEDED") {
      const url = String(task.output.video_url || "").replace(/^http:\/\/(dashscope-[a-z0-9-]+\.oss-)/u, "https://$1");
      const video = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!video.ok) throw new Error(`download failed ${video.status}`);
      fs.writeFileSync(output, Buffer.from(await video.arrayBuffer()));
      fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, completedAt: new Date().toISOString(), bytes: fs.statSync(output).size }, null, 2));
      console.log(`saved ${output}`);
      return;
    }
    if (status === "FAILED" || status === "CANCELED") throw new Error(`task ${status}: ${task.output.message || task.output.code || ""}`);
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }
  throw new Error("Still running after 20 minutes; run the same command again later to resume the same task.");
}).then(() => app.exit(0), (error) => { console.error(error instanceof Error ? error.message : String(error)); app.exit(1); });
