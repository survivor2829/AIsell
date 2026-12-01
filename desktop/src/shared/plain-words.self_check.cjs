const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { EventEmitter } = require("node:events");
const { plainWords, plainPayload, plainRenderer } = require("./plain-words.cjs");

const NAMES = /百炼|火山(?:引擎|方舟|语音|识别)|DeepSeek|APIMart|豆包|通义|gpt-image|Wan ?3|万相/i;
for (const [from, to] of [
  ["百炼返回了无法解析的结果。", "AI 服务返回了无法解析的结果。"],
  ["请先配置百炼 API Key。", "请先配置AI 服务。"],
  ["火山请求中断或超时，结果不明，已停止自动重提。", "AI 服务请求中断或超时，结果不明，已停止自动重提。"],
  ["火山语音拒绝本次合成（代码 12），请检查音色权限、服务开通状态与额度。", "AI 服务拒绝本次合成（代码 12），请检查音色权限、服务开通状态与额度。"],
  ["DeepSeek 返回空内容，自动回复已暂停。", "AI 服务 返回空内容，自动回复已暂停。"],
  ["APIMart 拒绝了封面请求，本次不会自动重提。", "生图服务 拒绝了封面请求，本次不会自动重提。"],
  ["无法连接阿里百炼，请检查网络、接口地址和代理设置", "无法连接AI 服务，请检查网络、接口地址和代理设置"]
]) { assert.equal(plainWords(from), to); assert.doesNotMatch(plainWords(from), NAMES); }
assert.equal(plainWords("deepseek_api_invalid_key"), "deepseek_api_invalid_key", "错误码页面要比对，不动");
assert.equal(plainWords("火山石地面怎么洗"), "火山石地面怎么洗", "普通词不误伤");
assert.equal(plainWords("阿里巴巴园区保洁"), "阿里巴巴园区保洁");
assert.equal(plainWords(undefined), undefined);

// 只换报错和原因，客户自己写的内容原样返回。
const task = { ok: false, error: "DeepSeek 文案生成失败", task: { message: "豆包枕头今天特价", script: "DeepSeek 培训班招生", ai_reason: "DeepSeek 文案生成失败（x），已使用固定话术",
  results: [{ name: "豆包妈妈", reason: "APIMart 超时，请重试" }] } };
const shown = plainPayload("wechat-workflow:list", task);
assert.equal(shown.error, "AI 服务 文案生成失败");
assert.equal(shown.task.message, "豆包枕头今天特价"); assert.equal(shown.task.script, "DeepSeek 培训班招生"); assert.equal(shown.task.results[0].name, "豆包妈妈");
assert.doesNotMatch(shown.task.ai_reason + shown.task.results[0].reason, NAMES);
assert.equal(task.error, "DeepSeek 文案生成失败", "主进程的原件不动");
const clean = { ok: true, items: [{ title: "x" }] };
assert.equal(plainPayload("content-engine:list", clean), clean, "没有要换的就原样返回，不复制");
assert.equal(plainPayload("content-engine:get", { status: "failed", message: "百炼转写任务超时。" }).message, "AI 服务转写任务超时。");
assert.equal(plainPayload("content-engine:get", { error: { code: "cloud_x", message: "百炼拒绝了本次分析请求。" } }).error.message, "AI 服务拒绝了本次分析请求。");
for (const channel of ["geo:state", "feedback:status", "diagnostics:read"]) assert.equal(plainPayload(channel, { error: "豆包页面没打开" }).error, "豆包页面没打开", channel);
const bytes = new Uint8Array([1, 2]); assert.equal(plainPayload("content-engine:file", { data: bytes }).data, bytes);

// 监听能装也能摘。
(async () => {
  const bus = new EventEmitter(), raw = { invoke: async () => ({ ok: false, error: "百炼请求失败" }), on: bus.on.bind(bus), removeListener: bus.removeListener.bind(bus), send() {} };
  const ipc = plainRenderer(raw), got = [], handler = (_event, value) => got.push(value);
  assert.equal((await ipc.invoke("content-engine:x")).error, "AI 服务请求失败");
  ipc.on("touch-task:update", handler); bus.emit("touch-task:update", {}, { reason: "DeepSeek 超时，请稍后" });
  ipc.removeListener("touch-task:update", handler); bus.emit("touch-task:update", {}, { reason: "x" });
  assert.deepEqual(got, [{ reason: "AI 服务 超时，请稍后" }]);
  assert.equal(bus.listenerCount("touch-task:update"), 0);

  // 两个预加载脚本都只能用换过词的出口；页面里直接写的字也不能有供应商名字（GEO 里是客户要查的 AI，不算）。
  const root = path.join(__dirname, "..");
  for (const file of ["preload.cjs", "preload.dev.cjs"]) {
    const source = fs.readFileSync(path.join(root, "main", file), "utf8");
    assert.match(source, /const ipcRenderer = plainRenderer\(/, file);
    assert.equal((source.match(/require\("electron"\)/g) || []).length, 1, file);
  }
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => item.isDirectory() ? walk(path.join(dir, item.name)) : [path.join(dir, item.name)]);
  const geo = /Geo|BusinessAssistantPage|VideoExamples|XiaoxiSprite/;
  for (const file of walk(path.join(root, "renderer")).filter((name) => /\.tsx?$/.test(name) && !geo.test(path.basename(name)))) {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const text = line.replace(/^\s*(?:\/\/|\*|\/\*|\{\/\*).*$/, "").replace(/\s\/\/ .*$/, "");
      if (/[一-鿿]/.test(text)) assert.doesNotMatch(text.replace(/[A-Za-z_$][\w$]*(?:DeepSeek|Bailian|Volc)[\w$]*/g, "").replace(/(?:deepSeek|bailian|volcengine)\w*/g, ""), /百炼|火山(?:引擎|方舟|语音|识别)|DeepSeek|APIMart|通义|gpt-image|Wan ?3|万相/, path.basename(file));
    }
  }
  console.log("plain words self-check passed: no supplier names leave for the page, customers' own words untouched");
})().catch((error) => { console.error(error); process.exit(1); });
