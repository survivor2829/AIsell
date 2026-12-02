// One paid Wan3 image-to-video clip for the login presenter (5 s, 720P, silent),
// sent through the provider gateway with the test profile's saved license.
// Usage: npx electron scripts/generate-login-presenter-loop.cjs --role production [--kind greet|idle|work|cheer] --input <frame.jpg> --output <clip.mp4>
// greet/idle: the login page (2026-10-26). work/cheer: the home page (2026-12-01): each employee at her own job, and glad about a good week.
// The operation id is written to <clip.mp4>.receipt.json before submitting. Running again
// replays that gateway receipt and polls the same task; it never submits a second paid request.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { app, safeStorage } = require("electron");
const { cloudConfig } = require("../src/main/cloud-config.cjs");
const { createLicenseStore } = require("../src/main/license-auth-ipc.cjs");
const { createAccountStore } = require("../src/main/account-store.cjs");
const { createProviderGatewayClient } = require("../src/main/provider-gateway-client.cjs");

// Each presenter greets once in their own character and the page then holds the last frame,
// so every clip ends on a relaxed, natural smile. 小影's clip (2026-10-26) used the first prompt.
const STAGE = "镜头完全固定不动，背景始终是同一片纯色，不出现任何新的物体、文字或光效；人物的样貌、发型、服装、颜色和手中平板的画面保持不变；"
  + "动作轻柔自然、不夸张；最后一秒停在放松自然的微笑，看着镜头，身体保持稳定。";
const PROMPTS = {
  production: "画面中的人物面向镜头站立，自然地眨眼、微笑，轻轻点一下头，然后抬起一只手友好地挥手打招呼，再自然放下手，回到开头的姿势。"
    + "镜头完全固定不动，背景始终是同一片纯色，不出现任何新的物体、文字或光效；人物的样貌、发型、服装和颜色保持不变；动作轻柔自然，首尾姿态一致，便于循环播放。",
  agent: "画面中的女生先低头用手里的笔在平板上轻点一下，像刚回完一条消息，然后抬头看向镜头，俏皮地歪一下头、眨一下眼，露出灿烂热情的笑容。" + STAGE,
  operations: "画面中戴眼镜的女生用空着的那只手轻轻扶一下眼镜，然后看向镜头，露出自信又温柔的浅笑，轻轻点一下头，显得专注细致。" + STAGE,
  business: "画面中的男生先低头看一眼手中平板上的数据，然后抬起头沉稳地看向镜头，自信地微笑，轻轻点一下头，像在说「交给我」。" + STAGE,
  materials: "画面中的女生把手里的平板稍微转向镜头，像在展示里面的素材，然后温柔地笑着微微歪头，轻轻眨一下眼。" + STAGE,
  tutorials: "画面中的女生用手指轻点一下平板上的播放按钮，然后看向镜头，亲切耐心地微笑，轻轻点一下头，像在说「跟我一步步来」。" + STAGE
};
// Home page: what each one does for you, ending looking at you with a smile (the page then holds that frame).
// A work clip plays without sound, so the lips must not move (user 2026-12-01: lips that move must be heard); "像在说「…」"
// made the model talk, so no line is put in their mouths.
const SILENT = "全程闭着嘴微笑，嘴唇不动，不说话，不张嘴。";
const WORK = {
  production: "画面中的男生抬起两只手，用拇指和食指在胸前比出一个取景框，像在给产品构图拍视频，然后放下手，看着镜头自信地笑着竖起大拇指，再自然放下手。" + STAGE,
  agent: "画面中的女生低头用手里的笔在平板上快速连点几下，像在一条条回复客户的消息，然后抬头看向镜头，闭着嘴温柔地微笑，轻轻点一下头。" + SILENT + STAGE,
  operations: "画面中戴眼镜的女生低头用空着的那只手在平板上轻轻画了几笔，像在给一张产品图排版，然后满意地抬头看向镜头，温柔地笑着点一下头。" + STAGE,
  business: "画面中的男生低头用手指在平板上向上滑了一下，像发现了一条好线索，眼睛一亮，抬头看向镜头，闭着嘴自信地微笑，轻轻点一下头。" + SILENT + STAGE,
  materials: "画面中的女生低头用手指在平板上轻轻滑动、点选，像在整理一张张现场照片，然后抬头看向镜头，满意地微笑，轻轻点一下头。" + STAGE,
  tutorials: "画面中的女生用手指在平板上从左往右轻滑两下，像在切换几个平台账号，然后看向镜头，闭着嘴亲切地微笑，轻轻点一下头。" + SILENT + STAGE
};
// A good week: glad, not acted; the hands keep hold of whatever they hold.
// 小影 holds nothing: naming a tablet made the model put one in his hands (2026-12-01), so his stage leaves it out.
const STAGE_EMPTY_HANDED = STAGE.replace("和手中平板的画面", "").replace("人物的样貌、发型、服装、颜色保持不变", "人物的样貌、发型、服装、颜色保持不变，双手始终空着，不拿任何东西");
const CHEER_EMPTY_HANDED = "画面中的人物看着镜头，眼睛一亮，开心地笑出来，肩膀轻轻一扬，一只手在胸前握拳轻轻一挥，像在说「这周干得不错」，然后自然放下手，保持开心的笑容看着镜头。" + STAGE_EMPTY_HANDED;
const CHEER = "画面中的人物看着镜头，眼睛一亮，开心地笑出来，肩膀轻轻一扬，空着的那只手在胸前握拳轻轻一挥，像在说「这周干得不错」，然后自然放下手，保持开心的笑容看着镜头。" + STAGE;
// The idle clip starts from the greeting's last frame and loops after it: only life signs, no gestures.
const IDLE = "画面中的人物保持现在的站姿、手势和微笑完全不变，只有非常细微的自然动作：自然地眨一两次眼，胸口和肩膀随呼吸轻轻起伏，头部和眼神有极轻微的自然移动。"
  + "不挥手、不点头、不说话，手和手中的物品保持原位；镜头完全固定不动，背景始终是同一片纯色，不出现任何新的物体、文字或光效；人物的样貌、发型、服装和颜色保持不变；首尾姿态一致。";
const VIDEO_ROUTE = "/bailian/api/v1/services/aigc/video-generation/video-synthesis";

function readArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) throw new Error(`Invalid argument near ${argv[index] || "end"}.`);
    values[argv[index].slice(2)] = argv[index + 1];
  }
  return values;
}

const args = readArgs(process.argv.slice(2));
const kind = ["idle", "work", "cheer"].includes(args.kind) ? args.kind : "greet";
const prompt = kind === "idle" ? IDLE : kind === "work" ? WORK[args.role] : kind === "cheer" ? (args.role === "production" ? CHEER_EMPTY_HANDED : CHEER) : PROMPTS[args.role];
if (args.check !== "1" && !PROMPTS[args.role]) throw new Error(`--role must be one of ${Object.keys(PROMPTS).join(", ")}.`);
if (args.check === "1") { args.input = args.input || __filename; args.output = args.output || "check"; }
const input = path.resolve(String(args.input || "")), output = path.resolve(String(args.output || ""));
if (!fs.existsSync(input)) throw new Error("--input must point to the prepared 9:16 frame.");
if (!args.output) throw new Error("--output is required.");
const receiptFile = `${output}.receipt.json`;
const userData = path.join(app.getPath("appData"), "xiaoxi-active-touch-test");
app.setPath("userData", userData);
// The app keeps this profile's sign-in fresh; a script talking to the gateway at the same time makes the two trade the
// device token and the loser wipes the saved sign-in (2026-12-01, twice). Electron's lock is per profile: refuse while it is open.
if (!app.requestSingleInstanceLock()) { console.error("AI获客 is open on this profile: close it first, then run this again. Nothing was sent."); process.exit(2); }

app.whenReady().then(async () => {
  const config = cloudConfig({ developmentEdition: true });
  // The profile signs in with an account now (phone and password); its device token opens the session.
  const client = createProviderGatewayClient({ config, licenseStore: createLicenseStore({ rootDir: path.join(userData, "data"), safeStorage }),
    accountStore: createAccountStore({ rootDir: path.join(userData, "data"), safeStorage }),
    appId: config.appId, channel: config.channel, version: require("../package.json").version, buildId: "login-presenter-loop",
    // The device token belongs to this computer's install id; a made-up one is refused as an unknown device.
    installId: fs.readFileSync(path.join(userData, "data", "logs", "install-id"), "utf8").trim() }); // no made-up id: it would be refused and wipe the sign-in
  await client.initialize({ force: true, verify: true });
  const state = client.status();
  if (!state.ready) throw new Error(`Gateway session unavailable (${state.code || "unknown"}).`);
  if (!state.capabilities?.bailian_video) throw new Error("The gateway does not offer bailian_video for this license.");
  if (args.check === "1") { console.log(`gateway ready, bailian_video available, session until ${state.expiresAt}`); return; }
  const call = async (route, options = {}) => {
    const response = await client.fetch(client.url(route), { timeoutMs: 120_000, maxBytes: 4 * 1024 * 1024, ...options,
      headers: { Accept: "application/json", "Content-Type": "application/json", ...(options.headers || {}) } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(`gateway ${response.status}: ${body?.error?.message || body?.error || body?.message || "request failed"}`), { status: response.status });
    return body;
  };

  let receipt = fs.existsSync(receiptFile) ? JSON.parse(fs.readFileSync(receiptFile, "utf8")) : null;
  if (!receipt) {
    receipt = { role: args.role || "", kind, operationId: `login-${kind}-${args.role || "presenter"}-${randomUUID()}`, model: "wan3.0-video", resolution: "720P", seconds: 5, createdAt: new Date().toISOString() };
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
    const image = `data:image/jpeg;base64,${fs.readFileSync(input).toString("base64")}`;
    const body = { model: "wan3.0-video", input: { prompt, media: [{ type: "reference_image", url: image }] },
      parameters: { resolution: "720P", ratio: "9:16", duration: 5, audio: false, prompt_extend: false, watermark: false } };
    const submitted = await call(VIDEO_ROUTE, { method: "POST", body: JSON.stringify(body), headers: { "X-DashScope-Async": "enable", "X-Xiaoxi-Operation-Id": receipt.operationId } });
    receipt.taskId = submitted?.output?.task_id || "";
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
    console.log(`submitted ${receipt.taskId || "(no task id yet)"}`);
  }
  if (!receipt.taskId) {
    // The submission happened but its answer was lost: replay the gateway receipt, never resubmit.
    const replay = await call(`/operations/${receipt.operationId}`);
    receipt.taskId = replay?.output?.task_id || "";
    if (!receipt.taskId) throw new Error("The original request has no task id yet; check again later. No new request was sent.");
    fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
  }
  console.log(`polling ${receipt.taskId}`);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const task = await call(`/bailian/api/v1/tasks/${receipt.taskId}`);
    const status = task?.output?.task_status;
    if (status === "SUCCEEDED") {
      const url = String(task.output.video_url || "").replace(/^http:\/\/(dashscope-[a-z0-9-]+\.oss-)/u, "https://$1");
      const video = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!video.ok) throw new Error(`download failed ${video.status}`);
      fs.writeFileSync(output, Buffer.from(await video.arrayBuffer()));
      fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, completedAt: new Date().toISOString(), bytes: fs.statSync(output).size }, null, 2));
      console.log(`saved ${output}`);
      return;
    }
    if (status === "FAILED" || status === "CANCELED") throw new Error(`task ${status}: ${task.output.message || task.output.code || ""}`);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error("Still running after 20 minutes; run the same command again later to resume the same task.");
}).then(() => app.exit(0), (error) => { console.error(error instanceof Error ? error.message : String(error)); app.exit(1); });
