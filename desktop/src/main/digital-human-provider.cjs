const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { scrubSecretText } = require('../shared/internal-diagnostics.cjs');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { humanDirection } = require('./skills/cleaning-video-director/rules.cjs');
const { promptRef } = require("../shared/prompt-ref.cjs");

const MODEL = 'seedance-2.5';
const SAFE_ID = /^[A-Za-z0-9._-]{1,255}$/u;
const SCENES = Object.freeze([
  { id: 'studio', name: '简洁演播室', description: '干净简洁的专业演播室，中性色背景，柔和均匀灯光，留出与产品体量相符的空间，人物面部和产品清晰', action: '面向镜头讲解，按产品真实体量安排自然的展示动作' },
  { id: 'store', name: '门店陈列', description: '整洁真实的门店陈列区，货架有层次但不抢主体，自然灯光，宽敞的产品演示位置', action: '在适合产品体量的陈列位置介绍，指向清晰可见的细节' },
  { id: 'display', name: '产品展示台', description: '简约高质感的产品展示区，小件使用展示台，大件使用同风格地面展示区，人物和产品同画面，背景干净', action: '在产品旁介绍，按真实体量展示其正面或清晰可见的操作区域' },
]);
const PRODUCT_INTERACTION = promptRef("video.digital.product_interaction");
const VOICES = Object.freeze([
  { id: 'workbench', name: '沿用创作工作台声音', prompt: '沿用创作工作台已确认的配音声音' },
  { id: 'natural_female', name: '自然女声', prompt: '自然亲切的成年女性普通话，吐字清楚，节奏从容' },
  { id: 'steady_male', name: '沉稳男声', prompt: '沉稳自然的成年男性普通话，吐字清楚，不夸张播报' },
  { id: 'lively', name: '轻快讲解', prompt: '轻快有亲和力的普通话讲解，语气自然，语速适中' },
]);

const { API_BALANCE_MESSAGE, supplierBalanceRefused } = require('./provider-balance.cjs');
function fail(code, message, extra = {}) { return Object.assign(new Error(message), { code, ...extra }); }
function cleanMessage(value) {
  return scrubSecretText(value)
    .replace(/https?:\/\/\S+/giu, '[服务地址]').replace(/[A-Za-z]:[\\/][^\s"<>]+/gu, '[本地文件]').slice(0, 500);
}
function remoteUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw fail('digital_human_media_url_invalid', '服务未返回有效的素材地址。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443'
    || url.hostname === 'localhost' || url.hostname.endsWith('.local') || net.isIP(url.hostname.replace(/^\[|\]$/gu, ''))) {
    throw fail('digital_human_media_url_invalid', '服务返回的素材地址不受支持。');
  }
  return url.href;
}
function isPublicAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 169 && b === 254)
      && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0))
      && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && (b === 18 || b === 19));
  }
  // Public unicast IPv6 only; excludes loopback, link-local and mapped IPv4.
  return net.isIPv6(address) && /^[23]/u.test(address) && !/^2001:0*2:/iu.test(address);
}
function isSyntheticAddress(address) {
  return net.isIPv4(address) && /^198\.(18|19)\./u.test(address)
    || net.isIPv6(address) && /^2001:0*2:/iu.test(address);
}
// Some Windows VPNs synthesize benchmark addresses. Resolve those over HTTPS
// instead of trusting the synthetic address or disabling the private-IP guard.
function resolvePublicMediaAddressAt(hostname, origin) {
  return new Promise((resolve, reject) => {
    const endpoint = new URL('/resolve', origin);
    endpoint.searchParams.set('name', hostname);
    endpoint.searchParams.set('type', 'A');
    const request = https.get(endpoint, { timeout: 8000, headers: { Accept: 'application/dns-json' } }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 65536) response.destroy(fail('digital_human_media_dns_failed', '素材地址查询失败，云端结果已保留，可稍后继续。'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const records = (payload.Answer || []).filter((item) => item.type === 1)
            .map((item) => ({ address: item.data, family: 4 }));
          if (response.statusCode !== 200 || payload.Status !== 0 || !records.length
            || records.some(({ address }) => !net.isIPv4(address) || !isPublicAddress(address))) throw new Error('invalid DNS result');
          resolve(records);
        } catch (cause) { reject(fail('digital_human_media_dns_failed', '素材地址查询失败，云端结果已保留，可稍后继续。', { cause })); }
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(fail('digital_human_media_dns_timeout', '素材地址查询超时，云端结果已保留，可稍后继续。')));
  });
}
async function resolvePublicMediaAddress(hostname) {
  let failure;
  for (const origin of ['https://dns.alidns.com', 'https://dns.google']) {
    try { return await resolvePublicMediaAddressAt(hostname, origin); }
    catch (error) { failure = error; }
  }
  throw failure;
}
function safeLookup(hostname, options, callback, { lookup = dns.lookup, resolvePublic = resolvePublicMediaAddress } = {}) {
  lookup(hostname, { all: true }, (error, records) => {
    if (error) return callback(error);
    const complete = (resolved) => options?.all ? callback(null, resolved) : callback(null, resolved[0].address, resolved[0].family);
    if (records.length && records.some(({ address }) => isSyntheticAddress(address))
      && records.every(({ address }) => isPublicAddress(address) || isSyntheticAddress(address))) {
      Promise.resolve().then(() => resolvePublic(hostname)).then((resolved) => {
        if (!resolved.length || resolved.some(({ address }) => !isPublicAddress(address))) {
          return callback(fail('digital_human_media_host_invalid', '素材下载地址无法安全连接。'));
        }
        complete(resolved);
      }, callback);
      return;
    }
    const safe = records.filter(({ address }) => isPublicAddress(address));
    if (!safe.length || safe.length !== records.length) return callback(fail('digital_human_media_host_invalid', '素材下载地址无法安全连接。'));
    complete(safe);
  });
}
async function downloadMediaOnce(rawUrl, destination, { maxBytes = 160 * 1024 * 1024, redirects = 0 } = {}) {
  const url = remoteUrl(rawUrl);
  if (redirects > 3) throw fail('digital_human_download_redirects', '素材下载跳转过多。');
  const response = await new Promise((resolve, reject) => {
    const request = https.get(url, { lookup: safeLookup, timeout: 60000, headers: { 'User-Agent': 'Xiaoxi-Digital-Human/1' } }, resolve);
    request.on('error', reject);
    request.on('timeout', () => request.destroy(fail('digital_human_download_timeout', '素材下载超时，已保留云端任务。')));
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
    const next = new URL(response.headers.location || '', url).href;
    response.resume();
    return downloadMediaOnce(next, destination, { maxBytes, redirects: redirects + 1 });
  }
  if (response.statusCode !== 200 || Number(response.headers['content-length'] || 0) > maxBytes) {
    response.resume(); throw fail('digital_human_download_failed', '素材下载失败或文件过大，已保留云端任务。', { status: response.statusCode });
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.part`;
  let received = 0;
  try {
    await pipeline(response, new Transform({ transform(chunk, _encoding, done) {
      received += chunk.length;
      done(received > maxBytes ? fail('digital_human_download_too_large', '生成文件超出样片大小限制。') : null, chunk);
    } }), fs.createWriteStream(temporary, { flags: 'wx' }));
    if (!received) throw fail('digital_human_download_empty', '服务返回了空文件。');
    await fsp.rename(temporary, destination);
  } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); }
  return destination;
}
async function downloadMedia(rawUrl, destination, options = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await downloadMediaOnce(rawUrl, destination, options); }
    catch (error) {
      const transient = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
        'ERR_STREAM_PREMATURE_CLOSE', 'digital_human_download_timeout',
        'digital_human_media_dns_failed', 'digital_human_media_dns_timeout'].includes(error.code)
        || error.code === 'digital_human_download_failed' && (error.status === 429 || error.status >= 500);
      if (attempt >= 2 || !transient) throw error;
      // Retry only the read of the already-created result, never generation.
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}
function nodeOf(payload) { return Array.isArray(payload?.data) ? payload.data[0] || {} : payload?.data || payload || {}; }
function taskIdOf(payload) {
  const node = nodeOf(payload), id = node.task_id || node.id;
  if (!SAFE_ID.test(String(id || ''))) throw fail('digital_human_submission_unknown', '请求已发送，但未收到有效任务编号；请核对服务记录。', { outcomeUnknown: true });
  return id;
}
function resultUrl(payload, kind) {
  const node = nodeOf(payload), item = node.result?.[kind]?.[0];
  const url = Array.isArray(item?.url) ? item.url[0] : item?.url;
  return remoteUrl(url);
}
function previewPrompt(task) {
  const scene = SCENES.find((item) => item.id === task.sceneId);
  const direction = humanDirection({ scene, voice: VOICES.find((item) => item.id === task.voiceStyle) });
  return `${promptRef("video.digital.portrait_sheet.p1")}${scene.description}${promptRef("video.digital.portrait_sheet.p2")}${direction.character}${direction.visual}${direction.lighting}${PRODUCT_INTERACTION}${promptRef("video.digital.portrait_sheet.p3")}${JSON.stringify(task.script)}${promptRef("video.digital.portrait_sheet.p4")}`;
}
function videoPayload(task) {
  const scene = SCENES.find((item) => item.id === task.sceneId);
  const voice = VOICES.find((item) => item.id === task.voiceStyle);
  const direction = humanDirection({ scene, voice });
  if (!task.libraryAssets?.person || !task.libraryAssets?.preview) throw fail('digital_human_avatar_approval_required', '人物及预览形象尚未通过素材审核。');
  const references = [task.libraryAssets.preview, task.libraryAssets.person, task.productUrl];
  if (references.slice(0, 2).some((item) => !/^asset:\/\/[A-Za-z0-9._-]+$/u.test(item))) throw fail('digital_human_avatar_approval_required', '人物素材尚未取得已审核编号。');
  return {
    model: MODEL, duration: task.durationSeconds, resolution: task.videoResolution || '1080p', size: '9:16', output_format: 'mp4',
    omni_reference_task_type: 'reference', generate_audio: true,
    image_urls: references,
    prompt: `${promptRef("video.digital.video.p1")}${task.durationSeconds}${promptRef("video.digital.video.p2")}${task.videoResolution || '1080p'}${promptRef("video.digital.video.p3")}${direction.character}${direction.photography}${direction.visual}${direction.lighting}${promptRef("video.digital.video.p4")}${scene.description}里。${direction.activity}${PRODUCT_INTERACTION}${promptRef("video.digital.video.p5")}${JSON.stringify(task.script)}。声音：${direction.sound}${promptRef("video.digital.video.p6")}${direction.negative}`,
  };
}
function createDigitalHumanProvider({ gatewayClient, download = downloadMedia } = {}) {
  async function capabilities() {
    const message = '数字人服务未连接，暂时无法生成人物与产品预览，可以先保存草稿。';
    if (!gatewayClient?.isEnabled?.()) return { ready: false, code: 'digital_human_gateway_unavailable', message };
    const state = await gatewayClient.initialize({ verify: true });
    if (!state.ready) return { ready: false, code: 'digital_human_gateway_unavailable', message };
    const missing = ['apimart', 'apimart_video', 'apimart_avatar_assets'].filter((key) => !state.capabilities?.[key]);
    return missing.length ? { ready: false, code: 'digital_human_gateway_routes_missing', message: '数字人生成接口尚未接通，暂时无法生成人物与产品预览，可以先保存草稿。', missing }
      : { ready: true, code: '', message: '' };
  }
  async function request(route, { method = 'GET', body, operationId, headers = {}, timeoutMs } = {}) {
    // Queries reuse an existing order; paid submissions must remain one-shot.
    for (let attempt = 0; ; attempt += 1) {
      try { return await requestOnce(route, { method, body, operationId, headers, timeoutMs }); }
      catch (error) {
        const transient = error.code === 'digital_human_request_unconfirmed'
          || (['digital_human_provider_error', 'digital_human_response_invalid'].includes(error.code)
            && (error.status === 408 || error.status === 429 || error.status >= 500));
        if (method !== 'GET' || !transient || attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
  }
  async function requestOnce(route, { method, body, operationId, headers, timeoutMs = 270000 }) {
    let response;
    try {
      response = await gatewayClient.fetch(gatewayClient.url(route), { method, body: body instanceof Buffer ? body : body == null ? undefined : JSON.stringify(body),
        headers: { Accept: 'application/json', ...(body instanceof Buffer ? {} : { 'Content-Type': 'application/json' }), ...headers,
          ...(operationId ? { 'X-Xiaoxi-Operation-Id': operationId } : {}) }, timeoutMs, maxBytes: 24 * 1024 * 1024 });
    } catch (error) {
      if (error.code === 'PAID_CALLS_DISABLED') throw error;
      throw fail('digital_human_request_unconfirmed', '服务连接中断，请刷新核对进度，当前请求不会自动重复提交。', { outcomeUnknown: method === 'POST' });
    }
    const contentType = response.headers?.get?.('content-type') || response.headers?.['content-type'] || response.headers?.['Content-Type'] || '';
    if (response.ok && (headers['X-DashScope-SSE'] === 'enable' || contentType.startsWith('text/event-stream'))) {
      return require('./speech-stream.cjs').parseSpeechStream(await response.text());
    }
    let payload;
    try { payload = await response.json(); } catch { throw fail('digital_human_response_invalid', '服务返回的数据无法识别。', { outcomeUnknown: method === 'POST', status: response.status }); }
    if (!response.ok) {
      // The company gateway refuses new paid work once this customer's 算力 is used up.
      if (response.status === 402 && payload?.error === 'credit_exhausted') {
        throw fail('credit_exhausted', require('./provider-balance.cjs').creditMessage(payload), { outcomeUnknown: false, status: 402 });
      }
      const detail = cleanMessage(payload?.error?.message || payload?.error || payload?.message);
      const receiptQuery = method === 'GET' && /^\/operations\/[A-Za-z0-9_.:-]+$/u.test(route);
      // A receipt endpoint replays the upstream response. Only an identifiable
      // upstream rejection proves the original POST failed; session, missing
      // receipt and transport errors cannot authorize another purchase.
      const originalRequestRejected = receiptQuery && response.status >= 400 && response.status < 500
        && ![408, 409, 429].includes(response.status) && typeof payload?.request_id === 'string'
        && payload.request_id.length > 0 && typeof payload?.code === 'string' && payload.code.length > 0;
      const missingRoute = response.status === 404 && !payload?.code;
      // Our supplier account out of balance or quota. A receipt replay keeps its own rule:
      // only an identifiable upstream rejection proves the original request bought nothing.
      if (response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status)
        && supplierBalanceRefused(payload)) {
        throw fail('provider_balance_insufficient', API_BALANCE_MESSAGE,
          { outcomeUnknown: receiptQuery ? !originalRequestRejected : false, originalRequestRejected, status: response.status });
      }
      throw fail(missingRoute ? 'digital_human_route_unavailable' : 'digital_human_provider_error',
        missingRoute ? '数字人接口尚未部署或当前不可用，请在开发者工具检查服务版本。' : `服务未完成请求${detail ? `：${detail}` : `（${response.status}）`}`,
        { outcomeUnknown: receiptQuery ? !originalRequestRejected : method === 'POST' && (response.status >= 500 || response.status === 409),
          originalRequestRejected, status: response.status });
    }
    return payload;
  }
  function imageUploadBody(filePath) {
    const bytes = fs.readFileSync(filePath);
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw fail('digital_human_image_size', '请选择不超过20MB的图片。');
    const ext = path.extname(filePath).toLowerCase(), mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[ext];
    if (!mime) throw fail('digital_human_image_type', '请选择 JPG、PNG 或 WebP 图片。');
    const boundary = '----xiaoxi-digital-human-upload';
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="reference${ext}"\r\nContent-Type: ${mime}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } };
  }
  return { capabilities, request, imageUploadBody, download, taskIdOf, resultUrl, nodeOf,
    previewPayload: (task) => ({ model: 'gpt-image-2', prompt: previewPrompt(task), image_urls: [task.personUrl, task.productUrl], n: 1, size: '9:16', resolution: '1k' }),
    videoPayload,
  };
}
// 数字人各模块共用：只收约定的字段；本地任务文件必须在自己的目录里。
function assertKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) throw fail('digital_human_invalid_input', '请刷新页面后重试。');
}
function contained(root, relative) {
  const full = path.resolve(root, relative);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw fail('digital_human_path_invalid', '本地任务文件无效。');
  return full;
}
module.exports = { assertKeys, contained, createDigitalHumanProvider, downloadMedia, isPublicAddress, safeLookup, remoteUrl, fail, cleanMessage, nodeOf, taskIdOf, resultUrl, videoPayload, SCENES, VOICES, MODEL, SAFE_ID };
