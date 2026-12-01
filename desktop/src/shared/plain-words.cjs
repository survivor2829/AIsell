// Customers never see the names of our AI suppliers (user 2026-12-01). Hundreds of errors across the app and its
// engines carry them, some are matched to tell the kind of failure, and logs need them: so they stay as they are and
// are reworded in one place, where data leaves for the page (plainRenderer wraps the preload's ipcRenderer).
// Only error and reason fields are touched, never what a customer wrote.
const VENDORS = [
  [/DeepSeek\s*文案导演/gi, "AI 文案导演"],
  [/(?:阿里云?)?百炼内容主编/g, "AI 内容主编"],
  [/(?:阿里云?\s*)?百炼/g, "AI 服务"],
  // 火山灰、火山石… are ordinary words; everything else with 火山 is the supplier.
  [/火山(?!灰|石|岩|泥|口|爆|喷|地貌|土)(?:引擎|方舟|语音识别|语音|识别)?/g, "AI 服务"],
  [/方舟(?=模型|接口|服务|请求|平台)/g, "AI 服务"],
  [/(?:deepseek|dashscope)(?:[-\w.]*[\w])?/gi, "AI 服务"],
  [/apimart(?:[-\w.]*[\w])?|gpt-image[-\w.]*/gi, "生图服务"],
  // A customer can say 豆包 (a bun, a pillow): only with a word of the service after it.
  [/doubao[-\w.]*|豆包(?=\s*(?:语音|声音|音色|大模型|服务|接口|请求|返回|超时|API|Key|Seedream))/gi, "AI 服务"],
  [/(?:阿里)?通义(?:千问|万相|听悟)?|千问(?=请求|返回|接口|服务|模型)|万相(?=路线|请求|返回|接口|服务|模型|视频)|即梦(?=请求|返回|接口|服务|模型)/g, "AI 服务"],
  [/\b(?:qwen|seedance|seedream|cosyvoice|videoretalk)[-\w.]*|\bwan\s?[23](?:\.\d)?[-\w]*/gi, "AI 服务"],
  [/阿里(?:云)?(?:官方)?(?=视频|单价|语音|服务|上传|北京|音频|型号|区域|通道|接口|报价|模型|AI 服务)/g, "官方"]
];
const HAS_VENDOR = /百炼|火山|方舟|deepseek|dashscope|apimart|gpt-image|豆包|doubao|通义|千问|万相|即梦|qwen|\bwan\s?[23]|seedance|seedream|cosyvoice|videoretalk|阿里/i;
const CJK = /[\u4e00-\u9fff]/;
// What a customer named is never reworded: file paths, links, file names, quoted titles and words.
const NAMED = /[A-Za-z]:[\\/][^\s，。；：]*|\\\\[^\s，。；]+|https?:\/\/[^\s，。；]+|[^\s，。；：]+\.(?:mp4|mov|avi|mkv|wav|mp3|m4a|png|jpe?g|webp|gif|pdf|docx?|xlsx?|zip|json|txt|srt)\b|“[^”]*”|「[^」]*」|《[^》]*》/gi;
const KEYS = /API ?Key|API ?密钥|API ?Host|接口密钥/i;
const UNAVAILABLE = "AI 服务暂时不可用，请重启软件后再试，还不行请联系客服。";

// A code such as "deepseek_api_invalid_key" is compared by pages, so only sentences are reworded.
function plainWords(text) {
  if (typeof text !== "string" || !HAS_VENDOR.test(text) || !CJK.test(text)) return text;
  const kept = [];
  let result = text.replace(NAMED, (name) => { kept.push(name); return "\u0001" + (kept.length - 1) + "\u0002"; });
  const before = result;
  for (const [pattern, word] of VENDORS) result = result.replace(pattern, word);
  if (result === before) return text;
  // Keys are ours to set up: a customer can do nothing with "save the API Key".
  if (KEYS.test(result)) return UNAVAILABLE;
  result = result.replace(/(AI 服务|生图服务)(?:\s*\1)+/g, "$1").replace(/(AI 服务|生图服务|AI 文案导演|AI 内容主编|官方)\s+(?=[\u4e00-\u9fff])/g, "$1").replace(/([\u4e00-\u9fff])\s+(?=AI 服务|生图服务)/g, "$1");
  return result.replace(/\u0001(\d+)\u0002/g, (_all, index) => kept[Number(index)]);
}

// Fields that only ever hold our own wording.
const OWN_WORDS = /^(?:(?:.*_)?errors?|.*Errors?|(?:.*_)?error_?message|.*ErrorMessage|errorText|(?:.*_)?reasons?|.*Reasons?|technical_?detail|technicalDetail|status_?text|statusText|progress_?(?:msg|message|text)|progress(?:Message|Text)|estimate_?note|estimateNote)$/;
// Inside an error object only its sentences are ours; a name, path or id beside them is not.
const IN_ERROR = /^(?:message|detail|details|error|reason|hint|user_?message|userMessage|text)$/;
// These features' `message` is ours too; in the WeChat ones it is the customer's own message.
const MESSAGE_IS_OURS = /^(?:content-engine|product-video|digital-human|product-detail|product-detail-ai-settings|deepseek-api|official-materials|tutorials|social-accounts|social-nurture|social-publish):/;
// 吐槽中心 and 日志诊断 carry people's words and raw logs.
const LEFT_ALONE = /^(?:feedback|diagnostics|window-chrome|startup)[:_-]/;
// GEO: 豆包、千问、DeepSeek are what the customer looks up; only our own writing client's sentences are the supplier's.
const GEO = /^geo[:_-]/;
const OUR_CLIENT = /^(?:请先在 API ?密钥|已保存的 DeepSeek|请输入 DeepSeek|无法连接 DeepSeek|DeepSeek (?:API|请求|返回|本次|服务|文案|未返回|称呼))/;
const SPRITE = /^wechat-workflow:sprite/;

function reword(value, depth, own, word) {
  if (depth > 12 || value === null || typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  // Copied only where something changes: large lists pass through untouched.
  let copy = null;
  const list = Array.isArray(value);
  for (const key of Object.keys(value)) {
    const item = value[key];
    let next = item;
    if (typeof item === "string") { if (own(key)) next = word(item); }
    else if (item && typeof item === "object") {
      // reasons: ["…"] is a list of sentences; error: {message: "…"} an object with sentences in it.
      next = own(key) && !list ? (Array.isArray(item) ? item.map((entry) => typeof entry === "string" ? word(entry) : reword(entry, depth + 1, (name) => IN_ERROR.test(name), word))
        : reword(item, depth + 1, (name) => IN_ERROR.test(name), word)) : reword(item, depth + 1, own, word);
      if (Array.isArray(item) && Array.isArray(next) && next.every((entry, at) => entry === item[at])) next = item;
    }
    if (next !== item) { copy ||= list ? value.slice() : { ...value }; copy[key] = next; }
  }
  return copy || value;
}
function plainPayload(channel, value) {
  if (LEFT_ALONE.test(channel)) return value;
  const word = GEO.test(channel) ? (text) => OUR_CLIENT.test(text) ? plainWords(text) : text : plainWords;
  if (typeof value === "string") return SPRITE.test(channel) ? word(value) : value;
  if (SPRITE.test(channel)) return reword(value, 0, () => true, word);
  const message = MESSAGE_IS_OURS.test(channel);
  return reword(value, 0, (key) => OWN_WORDS.test(key) || (message && key === "message"), word);
}
// A refused call reaches the page as an Error whose message is shown.
function plainError(channel, error) {
  if (LEFT_ALONE.test(channel) || typeof error?.message !== "string") return error;
  const prefix = /^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/.exec(error.message)?.[0] || "";
  const text = error.message.slice(prefix.length), word = GEO.test(channel) && !OUR_CLIENT.test(text) ? text : plainWords(text);
  if (word === text) return error;
  return Object.assign(new Error(prefix + word), error.code !== undefined ? { code: error.code } : {});
}

function plainRenderer(ipcRenderer) {
  const wrapped = new WeakMap();
  const wrap = (channel, handler) => {
    if (!wrapped.has(handler)) wrapped.set(handler, new Map());
    const byChannel = wrapped.get(handler);
    if (!byChannel.has(channel)) byChannel.set(channel, (event, ...args) => handler(event, ...args.map((value) => plainPayload(channel, value))));
    return byChannel.get(channel);
  };
  return {
    invoke: async (channel, ...args) => {
      try { return plainPayload(channel, await ipcRenderer.invoke(channel, ...args)); }
      catch (error) { throw plainError(channel, error); }
    },
    send: (channel, ...args) => ipcRenderer.send(channel, ...args),
    on: (channel, handler) => ipcRenderer.on(channel, wrap(channel, handler)),
    removeListener: (channel, handler) => ipcRenderer.removeListener(channel, wrap(channel, handler))
  };
}

module.exports = { plainWords, plainPayload, plainError, plainRenderer };
