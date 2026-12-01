// Customers never see the names of our AI suppliers (user 2026-12-01). Hundreds of errors across the app and its
// engines carry them, some are matched to tell the kind of failure, and logs need them: so they stay as they are and
// are reworded in one place, where data leaves for the page (plainRenderer wraps the preload's ipcRenderer).
// Only error and reason fields are touched, never what a customer wrote.
const VENDORS = [
  // Longest first; a supplier's own product word goes with it.
  [/(?:阿里云?)?百炼内容主编/g, "AI 内容主编"],
  [/DeepSeek\s*文案导演/gi, "AI 文案导演"],
  [/(?:阿里云?\s*)?百炼(?:\s*(?:API\s*)?(?:Key|Host))?/gi, "AI 服务"],
  [/火山(?:引擎|方舟|语音识别|语音|识别)?(?:\s*(?:API\s*)?Key)?(?=[\s\S]|$)/gi, (match, offset, whole) => (
    // 火山 alone can be a word (火山灰、火山石): only our wording for the supplier is replaced.
    /^火山(?:引擎|方舟|语音|识别)/.test(match) || /^(?:请求|返回|接口|拒绝|服务|未)/.test(whole.slice(offset + match.length)) ? "AI 服务" : match)],
  [/DeepSeek(?:\s*API)?(?:\s*Key)?/gi, "AI 服务"],
  [/APIMart(?:\s*API)?(?:\s*Key)?/gi, "生图服务"],
  [/gpt-image-[\d.]+(?:-ext)?/gi, "生图服务"],
  [/(?:豆包|doubao)(?:\s*(?:API\s*)?Key|\s*(?:语音|Seedream))?/gi, "AI 服务"],
  [/通义(?:千问|万相)|万相路线|qwen[\w.-]*|\bwan\s?[23](?:\.\d)?[\w-]*|seedance[\w.-]*|seedream[\w.-]*|cosyvoice[\w.-]*|videoretalk/gi, "AI 服务"],
  [/阿里(?:云|官方)?(?=视频|单价|语音|服务|上传|北京)/g, ""]
];
const HAS_VENDOR = /百炼|火山|deepseek|apimart|gpt-image|豆包|doubao|通义|万相|qwen|wan\s?[23]|seedance|seedream|cosyvoice|videoretalk|阿里/i;
const CJK = /[一-鿿]/;

// A code such as "deepseek_api_invalid_key" is compared by pages, so only sentences are reworded.
function plainWords(text) {
  if (typeof text !== "string" || !HAS_VENDOR.test(text) || !CJK.test(text)) return text;
  let result = text;
  for (const [pattern, word] of VENDORS) result = result.replace(pattern, word);
  return result.replace(/((?:AI|生图) 服务)(?:\s*\1)+/g, "$1").replace(/(请先(?:配置|保存|填写并保存))\s*((?:AI|生图) 服务)/g, "$1$2").replace(/ {2,}/g, " ");
}

// Fields that only ever hold our own wording.
const OWN_WORDS = /^(?:(?:.*_)?error|(?:.*)Error|(?:.*_)?error_?message|(?:.*)ErrorMessage|errorText|reason|ai_reason|pause_?reason|blocked_?reason|failure_?reason|pauseReason|blockedReason|failureReason|attention_reason|technical_?detail|technicalDetail|status_?text|statusText|progress_?(?:msg|message|text)|progress(?:Message|Text))$/;
// These features' `message` is ours too; in the WeChat ones it is the customer's own message.
const MESSAGE_IS_OURS = /^(?:content-engine|product-video|digital-human|product-detail|product-detail-ai-settings|deepseek-api|official-materials|tutorials|social-accounts|social-nurture):/;
// GEO: 豆包、千问、DeepSeek are what the customer looks up. 吐槽中心 and 日志诊断 carry people's words and raw logs.
const LEFT_ALONE = /^(?:geo|feedback|diagnostics|account|license-auth|window-chrome|startup|cloud-maintenance)[:_-]/;
const SPRITE = /^wechat-workflow:sprite/;

function rewordAll(value, depth) {
  if (typeof value === "string") return plainWords(value);
  return reword(value, depth, () => true);
}
function reword(value, depth, own) {
  if (depth > 12 || value === null || typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  // Copied only where something changes: large lists pass through untouched.
  let copy = null;
  for (const key of Object.keys(value)) {
    const item = value[key];
    const next = own(key) ? (item && typeof item === "object" ? rewordAll(item, depth + 1) : plainWords(item)) : reword(item, depth + 1, own);
    if (next !== item) { copy ||= Array.isArray(value) ? value.slice() : { ...value }; copy[key] = next; }
  }
  return copy || value;
}

function plainPayload(channel, value) {
  if (LEFT_ALONE.test(channel)) return value;
  if (SPRITE.test(channel)) return rewordAll(value, 0);
  const message = MESSAGE_IS_OURS.test(channel);
  return reword(value, 0, (key) => OWN_WORDS.test(key) || (message && key === "message"));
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
    invoke: async (channel, ...args) => plainPayload(channel, await ipcRenderer.invoke(channel, ...args)),
    send: (channel, ...args) => ipcRenderer.send(channel, ...args),
    on: (channel, handler) => ipcRenderer.on(channel, wrap(channel, handler)),
    removeListener: (channel, handler) => ipcRenderer.removeListener(channel, wrap(channel, handler))
  };
}

module.exports = { plainWords, plainPayload, plainRenderer };
