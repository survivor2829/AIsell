const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeJsonAtomic } = require('./atomic-file.cjs');
const { diagnostics } = require('./diagnostics.cjs');
const { assertKeys, contained, fail, cleanMessage } = require('./digital-human-provider.cjs');
const { createBailianVideoProvider, ASYNC_HEADERS, ROUTES } = require('./bailian-video-provider.cjs');
const audioTools = require('./digital-human-audio.cjs');
const mediaTools = require('./reference-human-media.cjs');
const policy = require('../shared/reference-human.json');
const templates = require('../../remotion-packaging/narration-templates.json');
// Templates since v4 are laid out by the packaging plan (face-aware pages, camera, title room).
const planned = (id) => templates.templates.some((item) => item.id === id && item.version >= 4);
const { round } = require('./product-video-pricing.cjs');
const { createAutomaticVoiceClient } = require('./automatic-voice-client.cjs');
const { withBillingJob } = require('./provider-gateway-client.cjs');
const { createNarrationSources, publicSourceUrl } = require('./narration-sources.cjs');
const costs = require('./reference-human-costs.cjs');
const packaging = require('../../remotion-packaging/narration-plan.cjs');
const vision = require('./narration-vision.cjs');
const { scriptOriginality, scriptStructure } = require('./narration-originality.cjs');
const { reportFeatureOutcome } = require('./feature-outcome.cjs');

const TASK_ID = /^rh_[a-f0-9-]{36}$/u, ASSET_ID = /^rha_[a-f0-9-]{36}$/u;
const RUNNING = new Set(['audio_preparing', 'video_submitting', 'video_generating', 'packaging']);
const PACKAGING_QUERY_TIMEOUTS = 60;
const LABELS = { draft: '待确认制作费用', audio_preparing: '制作本人配音与字幕', preview_ready: '声音已就绪，待确认人物制作',
  video_submitting: '上传人物与口播', video_generating: '生成本人口播', packaging: '合成字幕与配乐', completed: '成片已就绪',
  needs_attention: '需要处理', outcome_unknown: '原请求待核对' };
const ownedSlot = (slot) => ['prepaid', 'free'].includes(slot?.slotType);
const currentVoice = (voice) => voice?.usable === true && (voice.speakerId || voice.model === policy.automaticVoice.model);
// 配音比视频长只能重写；识别对不上可以重新核对（复用已买的配音和识别，不再购买），核对规则修好后误判的任务能接着做。
const needsNewNarration = (task) => task.errorCode === 'reference_audio_too_long';

// Leave room for natural pauses; measured audio remains the authoritative duration.
const SCRIPT_KEYS = ['referenceAssetId', 'industry', 'business', 'referenceSource', 'generationIntentId', 'recoverOnly', 'libraryId', 'targetSeconds', 'mode', 'avoidTitles'];
const SCRIPT_SECONDS = [30, 45, 60];
// 版本 6（用户 2026-11-02）：客户只录 10 秒以上，画面由对口型服务按「倒放-正放」交替接长到配音长度
// （video_extension，按生成视频时长计费），稿子按客户选的时长写，不再受视频长度限制。
const EXTENDED_VERSION = 6;
// 没有指定时长的写稿（爆款链接一键出片、完整页）按 45 秒写。
const DEFAULT_SCRIPT_SECONDS = 45;
// 报价按稿子估的最长配音：每秒 3.4 个字再加 3 秒（为自然语速的克隆音色留出余量），封顶 119 秒（不超过对口型服务 120 秒上限）。
// 数字按一个半字算：1280 念「一千二百八十」，念出来比写出来长。
const MAX_REFERENCE_AUDIO_SECONDS = policy.limits.maxSeconds - 1;
const voiceSecondsFor = (script) => { const text = String(script || ''); return Math.min(MAX_REFERENCE_AUDIO_SECONDS, Math.ceil(([...text].length + (text.match(/[0-9]/gu) || []).length / 2) / 3.4) + 3); };
function libraryOriginality(reported) {
  const ratio = Number(reported?.overlapRatio), limit = Number(reported?.limit) || 0.15;
  if (!Number.isFinite(ratio) || ratio < 0) return null;
  return { overlapRatio: ratio, limit, attempts: reported.attempts === 2 ? 2 : 1, passed: ratio <= limit, fragments: [] };
}

function narrationPlan(seconds) {
  const maximumSeconds = Math.floor(seconds);
  return { maximumSeconds, minimumSeconds: Math.floor(maximumSeconds * .85),
    maxCharacters: Math.floor((maximumSeconds - 1) * 3.5) };
}

// Live price pages (help.aliyun.com, apimart.ai) only feed the estimate shown before paying; the
// gateway meters what is actually charged. When they cannot be read, the price bundled in
// reference-human.json is used, but only while it is under half a year old.
const BUNDLED_PRICE_MAX_AGE_MS = 180 * 86400000;
function bundledPriceUsable(checkedOn, code) {
  const age = Date.now() - Date.parse(checkedOn);
  if (!(age >= 0 && age <= BUNDLED_PRICE_MAX_AGE_MS)) {
    throw fail(code, '暂时读不到最新价格，软件内置价格也已超过半年未更新，请升级软件后再试；未提交付费制作。');
  }
}

function createReferenceHumanService(options = {}) {
  const root = path.join(options.rootDir, 'reference');
  const provider = options.referenceProvider || createBailianVideoProvider(options);
  const sources = options.narrationSources || createNarrationSources();
  const automaticVoice = options.automaticVoiceClient || createAutomaticVoiceClient({ provider, rootDir: path.join(root, 'voices'), uploadSample: options.uploadReferenceMedia ? (source, hash) => options.uploadReferenceMedia(provider, source, hash, policy.automaticVoice.enrollmentModel) : undefined });
  const media = { ...mediaTools, ...options.referenceMedia }, audio = { ...audioTools, ...options.audioTools };
  const active = new Map(); let closed = false, held = false, admissions = 0;
  const scriptRequests = new Map();
  const DRAFT_KEYS = ['id', 'referenceAssetId', 'script', 'title', 'captionStyleId', 'musicTrackId', 'industry', 'business', 'voiceStyleId', 'emphasisPhrases', 'referenceSource', 'includeCover', 'coverStyle', 'remakeOfTaskId', 'packagingMode', 'soundEffects'];
  const assertOpen = () => { if (closed || held || global.__xiaoxiUpdateHold) throw fail('UPDATE_IN_PROGRESS', '软件正在更新，请稍后继续。'); };
  const admit = (fn) => async (...args) => { assertOpen(); admissions++; try { return await fn(...args); } finally { admissions--; } };
  async function coverPricesOrBundled() {
    let prices;
    try { prices = await options.readCoverPrices?.(); } catch { prices = undefined; }
    if (prices?.imageUsd > 0 && prices.fxCnyPerUsd > 0) return prices;
    bundledPriceUsable(policy.coverPriceFallback.checkedOn, 'reference_cover_price_unavailable');
    return { ...policy.coverPriceFallback, fallback: true };
  }
  function read(id, kind = 'tasks') {
    if (!(kind === 'tasks' ? TASK_ID : ASSET_ID).test(String(id || ''))) throw fail('reference_not_found', '请重新选择人物或任务。');
    const item = JSON.parse(fs.readFileSync(contained(root, `${kind}/${id}.json`), 'utf8'));
    if (item.id !== id) throw fail('reference_record_invalid', '记录无法核对，原资料已保留。');
    return item;
  }
  function save(item, kind = 'tasks') { item.updatedAt = new Date().toISOString(); writeJsonAtomic(contained(root, `${kind}/${item.id}.json`), item); }
  const file = (relative) => contained(root, relative);
  function verified(relative, digest) {
    const bytes = fs.readFileSync(file(relative));
    if (media.sha256(bytes) !== digest) throw fail('reference_media_changed', '已保存的人物或音轨发生变化，原任务已保留。');
    return file(relative);
  }
  function publicAsset(item) {
    return { id: item.id, name: item.name, seconds: item.seconds, width: item.width, height: item.height,
      available: fs.existsSync(file(item.videoFile)) && fs.existsSync(file(item.audioFile)),
      previewDataUrl: fs.existsSync(file(item.posterFile)) ? `data:image/jpeg;base64,${fs.readFileSync(file(item.posterFile)).toString('base64')}` : '',
      audioQuality: item.audioQuality, narrationPlan: narrationPlan(item.seconds),
      voiceSampleReady: (item.audioQuality?.activeSeconds ?? Math.min(item.seconds, policy.limits.voiceMaxSeconds)) >= policy.limits.voiceMinSeconds,
      voice: item.voice ? { usable: Boolean(currentVoice(item.voice)), provider: item.voice.provider || 'volcengine' } : null,
      // 只告诉页面和一键成片「是否已确认过声音授权」，不暴露授权时间或声音编号。
      voiceConsented: Boolean(item.voice?.consentAt || item.consentAt) };
  }
  // One damaged record must not take the list, the 5-second resume timer or the app down with it
  // (1.2.90 field crash: JSON.parse threw inside the timer). The file stays as it is; it is reported once.
  const unreadable = new Set();
  function records(kind) {
    const directory = file(kind);
    if (!fs.existsSync(directory)) return [];
    const items = [];
    for (const name of fs.readdirSync(directory)) {
      const id = name.replace(/\.json$/u, '');
      if (!name.endsWith('.json') || !(kind === 'tasks' ? TASK_ID : ASSET_ID).test(id)) continue;
      try { items.push(read(id, kind)); }
      catch (error) {
        // Gone or locked for a moment (deleted meanwhile, antivirus, a rename in progress): just not this time.
        const damaged = error instanceof SyntaxError || error?.code === 'reference_record_invalid';
        if (!damaged || unreadable.has(`${kind}/${id}`)) continue;
        unreadable.add(`${kind}/${id}`);
        try { diagnostics().event('digital_human', 'record_unreadable', { record_kind: kind, error_code: error instanceof SyntaxError ? 'json_invalid' : String(error?.code || 'read_failed') }, { level: 'error', code: 'reference_record_unreadable' }); }
        catch { /* Reporting never changes the list. */ }
      }
    }
    return items;
  }
  const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
  function fields(record, names) {
    if (!record || typeof record !== 'object') return undefined;
    return Object.fromEntries(names.split(' ').filter(key => {
      const value = record[key];
      return ['string', 'number', 'boolean'].includes(typeof value) || Array.isArray(value) && value.every(item => typeof item === 'string');
    }).map(key => [key, record[key]]));
  }
  const designFields = design => fields(design, 'mode aspect title style frame_seconds');
  function publicReference(source) {
    if (!source) return source;
    const visible = fields(source, 'platform title body url author publishedAt collectedAt provenance') ?? {};
    if (visible.url !== undefined) visible.url = (sources.publicLink ?? publicSourceUrl)(visible.url);
    return { ...visible, metrics: fields(source.metrics, 'likes') };
  }
  const publicTask = (task) => ({ ...fields(task, 'id title script referenceAssetId captionStyleId musicTrackId status error errorCode createdAt updatedAt progress generatedVideoId actualDurationSeconds quoteRevision previewRevision voiceName industry business voiceStyleId emphasisPhrases sourceTaskId remakeOfTaskId includeCover coverStyle autoCoverState coverError audioSampleRate packagingMode soundEffects'),
    referenceSource: publicReference(task.referenceSource),
    videoFailure: fields(task.videoFailure, 'taskId requestId code message observedAt'),
    quote: task.quote && { ...fields(task.quote, 'schemaVersion maximumSeconds coverReserveCny coverStyle voiceProvider voiceModel enrollmentReserveCny maximumCny videoCny voiceReserveCny asrReserveCny videoCnyPerSecond note source checkedAt priceFallback priceCheckedOn'),
      estimate: fields(task.quote.estimate, 'minimumCny maximumCny minimumSeconds maximumSeconds characters voiceCny coverCny voiceCnyPer10kChars asrCnyPerHour voiceSource asrSource ratesCheckedOn coverConditional fxCnyPerUsd') },
    packagingPlan: task.packagingPlan && { templateId: task.packagingPlan.templateId, reasons: strings(task.packagingPlan.reasons),
      warnings: strings(task.packagingPlan.warnings), variant: fields(task.packagingPlan.variant, 'palette accent transition rhythm') },
    costUsage: costs.usage(task),
    coverQuote: task.coverQuote && { ...fields(task.coverQuote, 'revision maximumCny estimatedCny checkedAt note'), design: designFields(task.coverQuote.design) },
    coverRequest: task.coverRequest ? { submitted: true, design: designFields(task.coverRequest.design) } : undefined,
    pipelineVersion: task.version || 3, statusLabel: LABELS[task.status], canRefresh: task.status !== 'completed' || ['planned', 'submitted'].includes(task.autoCoverState),
    canResume: task.status === 'needs_attention' && !needsNewNarration(task) && !Object.values(task.operations || {}).some((op) => op.rejected),
    audioPrepared: Boolean(task.audioPreparedAt), audioAvailable: Boolean(task.audioFile), referenceName: referenceName(task.referenceAssetId) });
  // A damaged person record leaves the task listed without its name instead of hiding every task.
  function referenceName(id) { try { return read(id, 'assets').name; } catch { return ''; } }
  function workspace() {
    const location = file('workspace.json');
    if (!fs.existsSync(location)) return { preferences: {} };
    try {
      const saved = JSON.parse(fs.readFileSync(location, 'utf8'));
      validateWorkspace(saved);
      return publicWorkspace(saved);
    }
    catch { throw fail('reference_workspace_invalid', '上次编辑记录无法读取，原文件已保留，请从制作记录打开任务。'); }
  }
  function publicWorkspace(input) {
    const visible = { ...input };
    for (const key of ['draft', 'pendingScript', 'suggestion']) {
      if (input[key]?.referenceSource) visible[key] = { ...input[key], referenceSource: publicReference(input[key].referenceSource) };
    }
    return visible;
  }
  function validateWorkspace(input) {
    assertKeys(input, ['preferences', 'draft', 'taskId', 'pendingScript', 'suggestion']);
    if (JSON.stringify(input).length > 40000) throw fail('reference_workspace_invalid', '编辑内容过长，请缩短参考文案。');
    assertKeys(input.preferences || {}, ['referenceAssetId', 'captionStyleId', 'musicTrackId', 'includeCover', 'coverStyle', 'packagingMode', 'soundEffects']);
    if (input.draft) assertKeys(input.draft, DRAFT_KEYS);
    if (input.pendingScript) assertKeys(input.pendingScript, ['generationIntentId', 'referenceAssetId', 'industry', 'business', 'referenceSource']);
    if (input.suggestion) assertKeys(input.suggestion, ['title', 'script', 'emphasisPhrases', 'referenceSource']);
  }
  function saveWorkspace(input) {
    assertOpen();
    validateWorkspace(input);
    if (input.taskId) read(input.taskId);
    writeJsonAtomic(file('workspace.json'), input);
    return publicWorkspace(input);
  }
  async function capabilities() {
    try {
      const video = await provider.capabilities();
      if (video.ready && options.gatewayClient) {
        const state = await options.gatewayClient.initialize({ verify: true });
        if (!state.capabilities?.bailian_video) return { ready: false, message: '声音与人物服务暂未连接，仍可导入人物和保存文案。', voiceMode: 'automatic', captionStyles: policy.captionStyles };
      }
      return { ...video, voiceMode: 'automatic', captionStyles: policy.captionStyles };
    }
    catch { return { ready: false, message: '人物服务暂未连接，仍可导入视频和保存草稿。', voiceMode: 'automatic', captionStyles: policy.captionStyles }; }
  }
  async function importVideo(source) {
    const stat = fs.statSync(source);
    if (!stat.isFile() || stat.size < 1 || stat.size > policy.limits.videoMaxBytes) throw fail('reference_video_invalid', '请选择300MB以内的真人视频。');
    const digest = media.sha256(fs.readFileSync(source));
    const existing = records('assets').find((item) => item.sourceSha256 === digest);
    if (existing) { verified(existing.videoFile, existing.videoSha256); verified(existing.audioFile, existing.audioSha256); return publicAsset(existing); }
    const id = `rha_${randomUUID()}`, directory = file(`assets/${id}`);
    let measured;
    try { measured = await media.prepareReference(source, directory, options.ffmpegPath || 'ffmpeg'); }
    catch (error) { if (typeof error.code === 'string') throw error; throw fail('reference_video_decode_failed', '视频读取或转换未完成，请选择能正常播放的本人视频后重试；原片没有改动。'); }
    if (measured.sourceSha256 !== digest) throw fail('reference_source_changed', '原视频在导入时发生变化，请重新选择。');
    const item = { id, name: path.basename(source), ...measured, videoFile: `assets/${id}/reference.mp4`, audioFile: `assets/${id}/voice.wav`, posterFile: `assets/${id}/poster.jpg`,
      voiceSampleReady: Math.min(measured.seconds, policy.limits.voiceMaxSeconds) >= policy.limits.voiceMinSeconds, createdAt: new Date().toISOString() };
    save(item, 'assets'); return publicAsset(item);
  }
  async function trainVoice(input) {
    assertKeys(input, ['assetId', 'speakerId', 'customerConsent']);
    if (input.customerConsent !== true) throw fail('voice_clone_consent_required', '请确认视频和声音来自本人或已获授权。');
    const item = read(input.assetId, 'assets');
    if (Math.min(item.seconds, 30) < 14) throw fail('reference_voice_short', '这条历史声音路线需要至少14秒讲话，请选择更长视频；原视频已保留。');
    if (!options.voiceCloneClient) throw fail('voice_clone_unavailable', '声音复刻服务尚未连接。');
    const inventory = await options.voiceCloneClient.list(), slot = inventory.items.find((s) => s.speakerId === input.speakerId);
    if (!ownedSlot(slot)) throw fail('reference_voice_billing_unknown', '仅使用已核实的预付费或免费音色槽位，不自动使用可能首次合成收费的槽位。');
    if (item.voice?.speakerId && item.voice.speakerId !== input.speakerId) throw fail('reference_voice_locked', '这个人物已经绑定音色，请继续查询原音色，不要重复建立。');
    if (!item.voice) {
      if (!slot.trainable) throw fail('reference_voice_slot_unavailable', '所选音色槽位无法建立新声音，请核对可用槽位。');
      item.voice = { speakerId: input.speakerId, operationId: randomUUID(), status: 'submitting', consentAt: new Date().toISOString() }; save(item, 'assets');
    }
    // A crash or second click reuses the same operation and sample. The voice
    // client recovers its journal instead of training an occupied slot again.
    const result = await options.voiceCloneClient.train({ speakerId: input.speakerId, audioFile: verified(item.audioFile, item.audioSha256), customerConsent: true, operationId: item.voice.operationId });
    item.voice = { ...item.voice, ...result }; save(item, 'assets'); return publicAsset(item);
  }
  async function voiceStatus(assetId) {
    const item = read(assetId, 'assets');
    if (item.voice?.speakerId) { item.voice = { ...item.voice, ...await options.voiceCloneClient.status({ speakerId: item.voice.speakerId }) }; save(item, 'assets'); }
    return publicAsset(item);
  }
  // 极简页面上传视频时，本人勾选「视频和声音是我本人的」：记下确认时间，之后制作不再重复询问。
  function confirmConsent(assetId) {
    assertOpen();
    if (!ASSET_ID.test(String(assetId || ''))) throw fail('reference_asset_not_found', '请重新上传本人视频。');
    const item = read(assetId, 'assets');
    if (!item.consentAt) { item.consentAt = new Date().toISOString(); save(item, 'assets'); }
    return publicAsset(item);
  }
  async function writeScript(input) {
    assertKeys(input, SCRIPT_KEYS);
    if (input.generationIntentId && !/^[a-f0-9-]{36}$/u.test(input.generationIntentId)) throw fail('reference_script_intent_invalid', '写稿操作标识无效，请重新进入文案页面。');
    if (input.libraryId !== undefined && (!/^[A-Za-z0-9]{1,64}$/u.test(String(input.libraryId)) || input.referenceSource)) throw fail('reference_script_library_invalid', '请从爆款文案库里选一条。');
    if ((input.targetSeconds !== undefined || input.libraryId !== undefined) && !SCRIPT_SECONDS.includes(input.targetSeconds)) throw fail('reference_script_seconds_invalid', '请选择 30、45 或 60 秒。');
    // 润色（用户 2026-12-03）：自己写的稿交给云端改成适合数字人念的样子，保留原意；不用文案库、不定时长。
    const polish = input.mode === 'polish';
    if (polish && (input.libraryId !== undefined || input.targetSeconds !== undefined || input.avoidTitles !== undefined
      || typeof input.referenceSource?.body !== 'string' || !input.referenceSource.body.trim() || input.referenceSource.body.length > 1000 || input.referenceSource.url)) throw fail('reference_script_mode_invalid', '先写好要润色的口播稿，1000 字以内。');
    // 换一篇：按这条爆款拆好的结构另写一篇，避开这张卡片上已经写过的标题；只用于文案库。
    if (!polish && (input.mode !== undefined || input.avoidTitles !== undefined) && (input.libraryId === undefined || !['rewrite', 'structure'].includes(input.mode ?? 'rewrite')
      || !Array.isArray(input.avoidTitles ?? []) || (input.avoidTitles ?? []).length > 10 || (input.avoidTitles ?? []).some((t) => typeof t !== 'string' || !t.trim() || t.length > 40))) throw fail('reference_script_mode_invalid', '请从爆款文案库里选一条再换一篇。');
    const identityFor = url => media.sha256(Buffer.from(JSON.stringify([input.referenceAssetId, input.industry, input.business, input.referenceSource && [input.referenceSource.platform, input.referenceSource.title, input.referenceSource.body, url], input.libraryId ?? null, input.targetSeconds ?? null, input.mode ?? null, input.avoidTitles ?? null])));
    const inputUrl = input.referenceSource?.url;
    const visibleUrl = publicSourceUrl(inputUrl);
    const identity = identityFor(visibleUrl);
    const intentKey = input.generationIntentId ? media.sha256(Buffer.from(JSON.stringify(['included_script_v3', input.generationIntentId]))) : null;
    const receipt = intentKey && fs.existsSync(file(`scripts/${intentKey}.json`)) ? JSON.parse(fs.readFileSync(file(`scripts/${intentKey}.json`), 'utf8')) : null;
    const sameLegacyIdentity = receipt?.reference?.url && publicSourceUrl(receipt.reference.url) === visibleUrl &&
      receipt.identity === identityFor(receipt.reference.url);
    if (receipt?.identity && !input.recoverOnly && receipt.identity !== identity && !sameLegacyIdentity) throw fail('reference_script_intent_changed', '这次写稿资料已变更，请查询原稿或明确选择重新写稿。');
    if (intentKey && input.recoverOnly && !receipt) throw fail('reference_script_not_submitted', '这次写稿没有已提交回执，未产生新的调用。可结束等待后重新确认写稿。');
    let reference = receipt?.reference, body = receipt?.body;
    if (!body) {
      reference = sources.validateReference(input.referenceSource);
      if (reference && !reference.body && reference.url) reference = sources.validateReference(await sources.read({ platform: reference.platform, url: reference.url }));
      // 文案库仿写可以在上传本人视频之前做：没有视频时按客户选的时长写，出片前再核对视频够不够长。
      const asset = (input.libraryId !== undefined || polish) && !input.referenceAssetId ? null : read(input.referenceAssetId, 'assets');
      if (asset && asset.seconds < policy.limits.narrationMinSeconds) throw fail('reference_video_short', `完整口播需要至少${policy.limits.narrationMinSeconds}秒人物视频，未提交写稿。`);
      const targetSeconds = input.targetSeconds ?? DEFAULT_SCRIPT_SECONDS;
      const library = input.libraryId !== undefined ? { libraryId: String(input.libraryId), ...(input.mode ? { mode: input.mode } : {}), ...(input.avoidTitles?.length ? { avoidTitles: input.avoidTitles.map((t) => t.trim()) } : {}) } : {};
      // 润色保持原稿的长短，不带时长。
      body = { ...(polish ? { mode: 'polish' } : { targetSeconds }),topic: String(input.industry || '').trim(), productFacts: String(input.business || '').trim(), ...library, ...(reference ? { reference: { platform: reference.platform, title: reference.title, body: reference.body, url: reference.url } } : {}) };
    }
    let key = intentKey;
    if (!key) {
      const fingerprint = payload => media.sha256(Buffer.from(JSON.stringify(['included_script_v2', payload])));
      if (body.reference) {
        const rawUrl = body.reference.url;
        const url = publicSourceUrl(rawUrl);
        const signed = rawUrl !== url ? rawUrl : sources.navigationLink?.(url);
        body.reference = { ...body.reference, url };
        // Reuse the pre-upgrade receipt when a reopened task supplies its public URL.
        if (signed && signed !== url) {
          const oldBody = { ...body, reference: { ...body.reference, url: signed } };
          const oldKey = fingerprint(oldBody);
          if (fs.existsSync(file(`scripts/${oldKey}.json`))) { key = oldKey; body = oldBody; }
        }
      }
      key ??= fingerprint(body);
    }
    if (scriptRequests.has(key)) {
      const current = scriptRequests.get(key);
      if (intentKey && !input.recoverOnly && current.identity !== identity) throw fail('reference_script_intent_changed', '写稿资料已变更，请先核对正在进行的原请求。');
      return current.promise;
    }
    const pending = writeScriptOnce(input, body, key, reference, identity).catch((error) => {
      if (String(error.message).includes('script_response_invalid')) error.message = '云端文案未通过完整性检查，原请求已保留，未自动重试。可以先手填文案；调整资料后重新写稿会使用新的套餐额度。';
      // 云端已自动重写过一次仍和原文重复太多：这条停下，不再扣额度。
      else if (String(error.message).includes('script_not_original')) error.message = '这条不适合仿写：改写后仍和原文重复太多，已停止，不会自动再写。可以换一条爆款，或直接填写文案。';
      else if (String(error.message).includes('viral_library_item_missing')) error.message = '这条爆款已经不在文案库里了，请换一条。';
      throw error;
    }).finally(() => scriptRequests.delete(key));
    scriptRequests.set(key, { promise: pending, identity }); return pending;
  }
  async function scriptQuota() {
    try { return await provider.request('/narration/script-quota'); }
    catch { return { quota: { status: 'unavailable', remaining: 0, limit: 0, used: 0 } }; }
  }
  async function writeScriptOnce(input, body, fingerprint, reference, identity) {
    assertKeys(input, SCRIPT_KEYS);
    const industry = body.topic, business = body.productFacts;
    if (!industry || industry.length > 80 || business.length > 2000) throw fail('reference_business_invalid', '请填写行业；产品资料最多2000字。');
    const journal = file(`scripts/${fingerprint}.json`);
    let record = fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, 'utf8')) : null;
    if (!record && input.recoverOnly) throw fail('reference_script_not_submitted', '这次写稿没有已提交回执，未产生新的调用。可结束等待后重新确认写稿。');
    const originalBody = body;
    if (body.reference) {
      const url = publicSourceUrl(body.reference.url);
      if (url !== body.reference.url) body = { ...body, reference: { ...body.reference, url } };
    }
    const requestHash = media.sha256(Buffer.from(JSON.stringify(body)));
    // Old journals hashed the signed URL. Preserve replay without issuing a second POST.
    if (record?.requestHash && record.requestHash !== requestHash &&
        (body === originalBody || record.requestHash !== media.sha256(Buffer.from(JSON.stringify(originalBody))))) throw fail('reference_script_intent_changed', '这次写稿资料已变更，请查询原稿或明确选择重新写稿。');
    if (record?.rejected) throw fail('reference_script_rejected', '原写稿请求未完成，请调整资料后重新生成，或直接填写文案。不会重发原请求。');
    reference = publicReference(reference);
    let response = record?.response;
    if (!response && record) {
      response = await provider.request(`/operations/${record.id}`);
    } else if (!response) {
      const { quota } = await provider.request('/narration/script-quota');
      if (quota?.status !== 'available') throw fail('reference_script_quota_unavailable', quota?.status === 'exhausted' ? '今天写稿次数太多了，明天再试；也可以先直接填写文案。' : '写稿服务暂时不可用，可以先直接填写文案。');
      record = { id: randomUUID(), createdAt: new Date().toISOString(), included: true, requestHash, body, reference, identity };
      writeJsonAtomic(journal, record);
      // 云端可能在同一笔操作里重写一次（两次上游调用，各最长 180 秒），等待时间要盖住两次。
      try { response = await provider.request('/narration/script', { method: 'POST', operationId: record.id, body, timeoutMs: 420000 }); }
      catch (error) { if (!error.outcomeUnknown) { record.rejected = true; writeJsonAtomic(journal, record); } throw error; }
    }
    if (!response || response.status === 'pending') throw fail('reference_submission_unknown', '原文案请求仍待核对，请稍后查询；不会重复写稿。', { outcomeUnknown: true });
    if (response.ok !== true || typeof response.title !== 'string' || !response.title.trim() || response.title.length > 24 || typeof response.script !== 'string' || !response.script.trim() || response.script.length > 500) throw fail('reference_script_incomplete', '原写稿结果尚未完整核实，保留原请求，可直接填写文案。');
    const emphasisPhrases = validateEmphasis(response.emphasisPhrases || [], response.script);
    record.response = response; writeJsonAtomic(journal, record);
    // A replayed receipt freezes the wording, not the account's remaining quota.
    const currentQuota = await scriptQuota();
    // 有参考时附上原创度（按最终正文在本地复算）和结构拆解；旧版云端没有这两项也照常返回正文。
    // 文案库仿写时原文只在云端，原创度用云端算好的结果；其余情况按最终正文在本地复算。
    const polished = body.mode === 'polish';
    const originality = polished ? null : body.libraryId ? libraryOriginality(response.originality) : scriptOriginality(response.script, reference, response.originality), structure = scriptStructure(response.structure);
    // 云端字数、英文检查重写一次后仍没通过的问题，原样告诉客户，不再自动扣额度重写。
    const problems = (Array.isArray(response.problems) ? response.problems : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim().slice(0, 80)).slice(0, 4);
    return { title: response.title, script: response.script, emphasisPhrases, quota: currentQuota.quota, industry, business, referenceSource: reference,
      ...(originality ? { originality } : {}), ...(structure.length ? { structure } : {}), ...(body.libraryId ? { libraryId: body.libraryId, targetSeconds: body.targetSeconds, problems } : {}), ...(polished ? { problems } : {}),
      // How long the final text reads, when the cloud could not bring a short draft up to length.
      ...(Number.isInteger(response.estimatedSeconds) && response.estimatedSeconds > 0 && response.estimatedSeconds <= 600 ? { estimatedSeconds: response.estimatedSeconds } : {}) };
  }
  function create(input) {
    assertOpen(); assertKeys(input, DRAFT_KEYS);
    if (input.remakeOfTaskId) read(input.remakeOfTaskId);
    const asset = read(input.referenceAssetId, 'assets');
    const previous = input.id ? read(input.id) : null;
    if (previous && previous.status !== 'draft') throw fail('reference_task_locked', '任务已开始，请新建口播；原任务与费用记录保留。');
    const script = String(input.script || '').trim();
    if (!script || [...script].length > 500) throw fail('reference_script_invalid', '请填写1—500字的完整口播。');
    if (String(input.industry || '').length > 80 || String(input.business || '').length > 2000) throw fail('reference_business_invalid', '行业最多80字，产品资料最多2000字。');
    let captionStyleId = input.captionStyleId || templates.defaultTemplateId;
    const packagingMode = input.packagingMode || (input.captionStyleId && !planned(input.captionStyleId) ? 'manual' : 'auto');
    if (!['auto', 'manual'].includes(packagingMode) || input.soundEffects !== undefined && typeof input.soundEffects !== 'boolean') throw fail('reference_packaging_invalid', '请选择智能匹配或手动风格。');
    if (packagingMode === 'auto') captionStyleId = packaging.choose(input).templateId;
    if (![...policy.captionStyles, ...templates.templates].some((s) => s.id === captionStyleId)) throw fail('reference_caption_invalid', '请选择有效的字幕样式。');
    const voiceDelivery = templates.voiceStyles.find((item) => item.id === (input.voiceStyleId || templates.defaultVoiceStyleId));
    if (!voiceDelivery) throw fail('reference_voice_style_invalid', '请选择有效的声音表达方式。');
    const emphasisPhrases = validateEmphasis(input.emphasisPhrases, script);
    if (input.includeCover !== undefined && typeof input.includeCover !== 'boolean') throw fail('reference_cover_invalid', '请选择是否生成AI封面。');
    const coverStyle = input.coverStyle || templates.templates.find((item) => item.id === captionStyleId)?.coverStyle || 'paper';
    if (!templates.coverStyles.some((item) => item.id === coverStyle)) throw fail('reference_cover_invalid', '请选择有效封面风格。');
    if (input.musicTrackId && !/^music_track_[A-Za-z0-9_-]{1,120}$/u.test(input.musicTrackId)) throw fail('reference_music_invalid', '请选择已有曲库中的配乐。');
    const task = { ...input, id: previous?.id || `rh_${randomUUID()}`, version: previous?.version === 5 ? EXTENDED_VERSION : previous?.version || EXTENDED_VERSION, script,
      packagingMode, soundEffects: input.soundEffects !== false,
      title: String(input.title || script.split(/[，。！？\n]/u)[0]).trim().slice(0, 24), captionStyleId, emphasisPhrases,
      voiceStyleId: voiceDelivery.id, voiceDelivery: { ...voiceDelivery, sampleRate: previous?.version < 4 ? 24000 : 48000 },
      // Covers are automatic by default; callers such as viral-pipeline that render
      // their own local cover may explicitly pass includeCover: false to avoid extra reserve.
      includeCover: input.includeCover !== false, engineCover: input.includeCover !== false, coverStyle, coverStyleExplicit: Boolean(input.coverStyle), referenceSource: sources.validateReference(input.referenceSource),
      referenceSeconds: asset.seconds, status: 'draft', operations: {}, progress: 0, createdAt: previous?.createdAt || new Date().toISOString() };
    save(task); return publicTask(task);
  }
  // 同一个人最近几条片子用过的包装组合（新的在前），包装时避开它们，连续几条不重样。
  const recentPackaging = (task) => records('tasks')
    .filter((other) => other.id !== task.id && other.referenceAssetId === task.referenceAssetId && other.packagingPlan?.variant)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 5)
    .map((other) => ({ templateId: other.packagingPlan.templateId, variant: other.packagingPlan.variant }));
  async function quote(id) {
    const task = read(id);
    if (task.status !== 'draft') return publicTask(task);
    // Nothing is paid for on a draft, and scripts are no longer capped to the recording: version 5 drafts move to the extended rules.
    if (task.version === 5) task.version = EXTENDED_VERSION;
    if (planned(task.captionStyleId)) {
      const asset = read(task.referenceAssetId, 'assets');
      const measured = await (options.analyzeNarration || vision.analyze)(verified(asset.videoFile, asset.videoSha256), file('layout-cache'), options.ffmpegPath || 'ffmpeg');
      task.packagingPlan = packaging.buildPlan(task, measured, [], false, recentPackaging(task));
      task.captionStyleId = task.packagingPlan.templateId;
      if (task.packagingPlan.blocked) { save(task); throw fail('reference_layout_crowded', '人物占据字幕区域，请换留白更多的素材；未开始付费制作。'); }
      if (!task.coverStyleExplicit) task.coverStyle = templates.templates.find(t => t.id === task.captionStyleId).coverStyle;
    }
    // The live price page is only for the estimate shown before paying; actual charges are metered
    // by the gateway. A slow or blocked network to help.aliyun.com must not stop the video, so a
    // failed read falls back to the price published in reference-human.json.
    let prices, priceFallback = false;
    try { prices = options.readReferencePrices ? await options.readReferencePrices() : policy.price; }
    catch { prices = undefined; }
    if (!(prices?.videoCnyPerSecond > 0) || !Number.isFinite(Date.parse(prices.checkedAt || prices.checkedOn))
      || Date.now() - Date.parse(prices.checkedAt || prices.checkedOn) > 30 * 86400000) {
      // The bundled price keeps its real date (priceCheckedOn) and is trusted for half a year at most.
      bundledPriceUsable(policy.price.checkedOn, 'reference_price_unavailable');
      prices = { ...policy.price, checkedAt: new Date().toISOString() }; priceFallback = true;
    }
    if (!(prices.videoCnyPerSecond > 0) || !Number.isFinite(Date.parse(prices.checkedAt || prices.checkedOn)) || Date.now() - Date.parse(prices.checkedAt || prices.checkedOn) > 30 * 86400000) throw fail('reference_price_unavailable', '人物驱动报价已过期或无法核实，未提交付费制作。');
    const maximumSeconds = task.version >= EXTENDED_VERSION ? voiceSecondsFor(task.script) : task.version >= 5 ? task.referenceSeconds : task.version >= 4 ? 45 : task.referenceSeconds;
    const videoCny = round(maximumSeconds * prices.videoCnyPerSecond), voiceReserveCny = round(Math.max(1, [...task.script].length * prices.voiceReserveCnyPer10kChars / 10000));
    let coverReserveCny = 0, coverPrices;
    if (task.includeCover) {
      coverPrices = await coverPricesOrBundled();
      if (!(coverPrices?.imageUsd > 0 && coverPrices.fxCnyPerUsd > 0)) throw fail('reference_cover_price_unavailable', '封面报价暂不可用，请稍后重试；尚未提交付费制作。');
      coverReserveCny = round(coverPrices.imageUsd * coverPrices.fxCnyPerUsd);
    }
    const asset = read(task.referenceAssetId, 'assets');
    task.voiceProvider = asset.voice?.speakerId ? 'volcengine' : 'bailian';
    const enrollmentReserveCny = task.voiceProvider === 'bailian' && !currentVoice(asset.voice) ? policy.automaticVoice.enrollmentReserveCny : 0;
    task.quote = { schemaVersion: task.version >= 4 ? 3 : 2, maximumSeconds, coverReserveCny, coverStyle: task.coverStyle, voiceProvider: task.voiceProvider, voiceModel: task.voiceProvider === 'bailian' ? policy.automaticVoice.model : '', enrollmentReserveCny,
      maximumCny: round(videoCny + voiceReserveCny + prices.asrReserveCny + enrollmentReserveCny + coverReserveCny), videoCny, voiceReserveCny,
      asrReserveCny: prices.asrReserveCny, videoCnyPerSecond: prices.videoCnyPerSecond,
      estimate: costs.estimate(task.script, maximumSeconds, prices, coverPrices, task.voiceProvider === 'bailian', task.version >= 5 ? narrationPlan(maximumSeconds).minimumSeconds : undefined),
      note: prices.note, source: prices.source, checkedAt: prices.checkedAt || prices.checkedOn,
      ...(priceFallback || coverPrices?.fallback ? { priceFallback: true, priceCheckedOn: policy.price.checkedOn } : {}) };
    task.quoteRevision = media.sha256(Buffer.from(JSON.stringify([task.script, task.referenceAssetId, task.captionStyleId, task.title, task.musicTrackId || '', task.voiceDelivery || null, task.emphasisPhrases || [], task.packagingMode || null, task.packagingPlan || null, task.soundEffects ?? null, task.quote])));
    save(task); return publicTask(task);
  }
  function recordVideoFailure(task, response) {
    const output = response?.output || response?.data?.output || response;
    const text = (value) => cleanMessage(String(value || '').slice(0, 1000));
    task.videoFailure = { taskId: task.videoTaskId, requestId: text(response?.request_id),
      code: text(output?.code), message: text(output?.message), observedAt: new Date().toISOString() };
    const reason = task.videoFailure.code === 'DataInspectionFailed'
      ? // 2026-11-06：背景有大字标语、LED 屏的出镜视频两次被拦，同一篇稿换背景简单的视频就通过。
      '这段出镜视频没通过平台内容审核，平台不说明具体原因。请换一段背景简单的正面讲话视频再出片：背景里不要有大字标语、广告屏幕或其他人。（故障编号：DataInspectionFailed，云端任务号已保存）'
      : `人物生成失败：${task.videoFailure.message || task.videoFailure.code || '服务未说明原因'}。`;
    task.error = `${reason} 原配音和回执已保留，不会自动重试扣费。`;
    save(task); return task.error;
  }
  function transition(task, status, values = {}) { Object.assign(task, { status, error: '', errorCode: '' }, values); save(task); }
  async function operation(task, name, execute, reserveCny) {
    assertOpen(); const prior = task.operations[name];
    if (prior?.response) return prior.response;
    if (prior?.rejected) throw fail('reference_request_rejected', '原请求已明确失败，请修改后新建；不会自动重复购买。');
    if (prior && !execute.recover) {
      const result = await provider.request(`/operations/${prior.id}`);
      if (!result || result.status === 'pending') throw fail('reference_submission_unknown', '原请求尚未核对完成，请继续查询；不会重新提交。', { outcomeUnknown: true });
      prior.response = result; save(task); return result;
    }
    const entry = prior || { id: randomUUID(), reserveCny, submittedAt: new Date().toISOString() };
    if (!prior) {
      if (!task.approvedQuoteRevision || round(Object.values(task.operations).reduce((sum, op) => sum + (op.reserveCny || 0), 0) + reserveCny) > task.approvedMaximumCny) throw fail('reference_budget_exceeded', '费用超出已确认上限，已停止，现有结果保留。');
      task.operations[name] = entry; save(task);
    }
    try { entry.response = await execute(entry.id); save(task); return entry.response; }
    catch (error) { if (!error.outcomeUnknown && !error.retrySafe) entry.rejected = true; save(task); throw error; }
  }
  async function prepare(id, revision, customerConsent = false, generateVideo = false) {
    const task = read(id);
    if (task.status !== 'draft' || !revision || revision !== task.quoteRevision) throw fail('reference_quote_confirmation_required', '请先查看当前文案的费用并点击确认。');
    if (Date.now() - Date.parse(task.quote?.checkedAt) > 86400000 || !Number.isFinite(Date.parse(task.quote?.checkedAt))) throw fail('reference_price_unavailable', '这份报价已过期，请重新核价后确认。');
    const asset = read(task.referenceAssetId, 'assets');
    if (![2, 3].includes(task.quote?.schemaVersion) || task.quote.voiceProvider !== task.voiceProvider) throw fail('reference_quote_confirmation_required', '声音制作方式已更新，请重新查看费用后确认。');
    const minimumReferenceSeconds = task.version >= EXTENDED_VERSION ? policy.limits.narrationMinSeconds : task.version >= 5 ? 15 : 45;
    if (task.version >= 4 && generateVideo && asset.seconds < minimumReferenceSeconds) throw fail('reference_video_short', `本任务需要至少${minimumReferenceSeconds}秒人物视频，未提交配音或人物生成。旧草稿可新建口播，按素材时长重新规划。`);
    if (task.packagingPlan?.blocked) throw fail('reference_layout_crowded', '当前素材没有足够字幕空间，未开始付费制作。');
    if (task.voiceProvider === 'bailian' && task.quote.voiceModel !== policy.automaticVoice.model) throw fail('reference_quote_confirmation_required', '本人配音服务已更新，请重新查看费用后确认。');
    if (!customerConsent && !asset.voice?.consentAt && !asset.consentAt) throw fail('voice_clone_consent_required', '请确认视频和声音来自本人或已获授权。');
    if (Math.min(asset.seconds, policy.limits.voiceMaxSeconds) < policy.limits.voiceMinSeconds) throw fail('reference_voice_short', '声音样本需要至少5秒清晰讲话，请照着页面上的那段话读一遍，10 秒以上就行。');
    if (task.voiceProvider === 'volcengine') {
      const slots = await options.voiceCloneClient.list();
      if (!asset.voice?.usable || !ownedSlot(slots.items.find((s) => s.speakerId === asset.voice.speakerId))) throw fail('reference_voice_billing_unknown', '已有本人声音状态无法核实，未开始付费制作。');
    }
    const state = await provider.capabilities(); if (!state.ready) throw fail('reference_provider_unavailable', state.message);
    if (options.gatewayClient) {
      const gateway = await options.gatewayClient.initialize({ verify: true });
      if (!gateway.capabilities?.volcengine_asr || task.voiceProvider === 'volcengine' && !gateway.capabilities?.volcengine_voice_clone) throw fail('reference_preparation_unavailable', '本人声音或字幕识别服务尚未连接，未开始付费制作。');
      if (task.voiceProvider === 'bailian') {
        if (!gateway.capabilities?.bailian_video) throw fail('reference_preparation_unavailable', '声音与人物服务暂未连接，未提交付费制作。');
        const models = await provider.request(`/bailian/api/v1/models?model=${encodeURIComponent(policy.automaticVoice.model)}`);
        if (!models.output?.models?.some((model) => model.model === policy.automaticVoice.model)) throw fail('reference_voice_model_unavailable', '当前服务没有可用的本人配音模型，未建立声音或提交付费制作。');
      }
    }
    // This page uses automatic music. Re-select from the current validated
    // catalog even when a historical draft carried an old track ID.
    const music = await options.selectMusic?.({ durationSeconds: task.version >= EXTENDED_VERSION ? Math.max(task.referenceSeconds, task.quote?.maximumSeconds || 0) : task.referenceSeconds });
    if (!music?.trackId) throw fail('reference_music_not_ready', '没有可用配乐，请先在曲库中准备可用音乐；未提交配音或人物生成。');
    task.musicTrackId = music.trackId;
    task.musicSelected = true;
    task.approvedQuoteRevision = revision; task.approvedMaximumCny = task.quote.maximumCny;
    task.voicePersonaId = asset.voice?.speakerId;
    task.customerConsentAt = new Date().toISOString();
    task.autoGenerateVideo = generateVideo === true;
    transition(task, 'audio_preparing'); void schedule(id); return publicTask(task);
  }
  async function advance(task) {
    if (task.status === 'audio_preparing') {
      const asset = read(task.referenceAssetId, 'assets');
      let sound;
      if (task.voiceProvider === 'bailian') {
        if (!currentVoice(asset.voice)) {
          const enroll = (operationId) => automaticVoice.enroll({ assetId: asset.id, audioFile: verified(asset.audioFile, asset.audioSha256), audioSha256: asset.audioSha256, operationId });
          enroll.recover = true;
          const voice = { ...await operation(task, 'voice_enrollment', enroll, task.quote.enrollmentReserveCny), consentAt: task.customerConsentAt };
          if (asset.voice) asset.voiceHistory = [...(asset.voiceHistory || []), asset.voice];
          asset.voice = voice;
          save(asset, 'assets');
        }
        const response = await operation(task, 'voice', (operationId) => automaticVoice.synthesize({ voice: asset.voice, text: task.script, operationId, delivery: task.voiceDelivery }), task.quote.voiceReserveCny);
        const rawFile = file(`tasks/${task.id}/narration.wav`);
        fs.mkdirSync(path.dirname(rawFile), { recursive: true });
        sound = task.audioFile ? null : await automaticVoice.materialize(response, rawFile);
      } else {
        const synthesize = (operationId) => options.voiceCloneClient.synthesize({ speakerId: task.voicePersonaId, text: task.script, operationId });
        synthesize.recover = true;
        sound = await operation(task, 'voice', synthesize, task.quote.voiceReserveCny);
      }
      const relative = `tasks/${task.id}/speech.wav`;
      if (!task.audioFile) {
        if (media.sha256(fs.readFileSync(sound.file)) !== sound.audio_digest) throw fail('reference_audio_changed', '配音摘要不一致，原回执已保留。');
        fs.mkdirSync(path.dirname(file(relative)), { recursive: true });
        const frozen = await audio.freezeAudio({ segments: [{ audioPath: sound.file, audioSha256: sound.audio_digest, preserveDuration: true }], destination: file(relative), preserveNativeRate: task.version >= 4, ffmpegPath: options.ffmpegPath || 'ffmpeg' });
        task.audioFile = relative; task.audioSha256 = frozen.sha256; task.audioSampleRate = frozen.sampleRate; save(task);
      }
      if (task.version >= 4 && !task.asrAudioFile) {
        const relativeAsr = `tasks/${task.id}/recognition.wav`;
        const copy = await audio.createAsrCopy({ source: verified(task.audioFile, task.audioSha256), destination: file(relativeAsr), ffmpegPath: options.ffmpegPath || 'ffmpeg' });
        task.asrAudioFile = relativeAsr; task.asrAudioSha256 = copy.sha256; save(task);
      }
      const measured = await audio.measureAudio({ source: verified(task.audioFile, task.audioSha256), ffmpegPath: options.ffmpegPath || 'ffmpeg' });
      // Version 6 checks the voice against the confirmed quote (up to MAX_REFERENCE_AUDIO_SECONDS); the recording is extended to fit it.
      if (task.version >= EXTENDED_VERSION && measured.seconds <= policy.limits.minSeconds) throw fail('reference_audio_too_long', `实际配音只有${measured.seconds.toFixed(1)}秒，太短了。请把文案写长一些再确认；已有配音保留，未购买人物视频。`, { measuredMs: Math.round(measured.seconds * 1000), maxMs: Math.round(task.quote.maximumSeconds * 1000) });
      const extendedLimit = Math.min(MAX_REFERENCE_AUDIO_SECONDS, task.quote.maximumSeconds || MAX_REFERENCE_AUDIO_SECONDS);
      if (task.version >= EXTENDED_VERSION && measured.seconds > extendedLimit) throw fail('reference_audio_too_long', `实际配音${measured.seconds.toFixed(1)}秒，超过了确认费用时的${extendedLimit}秒。请把文案改短一些再确认；已有配音保留，未购买人物视频。`, { measuredMs: Math.round(measured.seconds * 1000), maxMs: Math.round(extendedLimit * 1000) });
      if (task.version < EXTENDED_VERSION && (measured.seconds <= policy.limits.minSeconds || measured.seconds >= policy.limits.maxSeconds || measured.seconds > Math.min(task.referenceSeconds, task.quote.maximumSeconds || task.referenceSeconds))) throw fail('reference_audio_too_long', `实际配音${measured.seconds.toFixed(1)}秒，可用人物时长${Math.min(task.referenceSeconds, task.quote.maximumSeconds || task.referenceSeconds).toFixed(1)}秒。请缩短文案或补充更长参考视频；已有配音保留，未购买人物视频，不会加速或倒放人物。`, { measuredMs: Math.round(measured.seconds * 1000), maxMs: Math.round(Math.min(task.referenceSeconds, task.quote.maximumSeconds || task.referenceSeconds) * 1000) });
      task.actualDurationSeconds = measured.seconds; save(task);
      const asr = await operation(task, 'asr', (operationId) => provider.request('/volcengine/asr/recognize/flash', { method: 'POST', operationId,
        headers: { 'X-Api-Resource-Id': 'volc.bigasr.auc_turbo', 'X-Api-Sequence': '-1', 'X-Api-Request-Id': operationId },
        body: { user: { uid: 'xiaoxi-reference-human' }, audio: { data: fs.readFileSync(verified(task.asrAudioFile || task.audioFile, task.asrAudioSha256 || task.audioSha256)).toString('base64') }, request: { model_name: 'bigmodel', show_utterances: true, show_words: true, enable_punc: true } } }), task.quote.asrReserveCny);
      const utterances = (asr.result || asr.data?.result || asr.data || asr).utterances;
      const verification = audio.verifyTranscript(utterances, task.script, measured.seconds);
      task.utterances = verification.alignedUtterances || utterances;
      task.previewRevision = media.sha256(Buffer.from(JSON.stringify([task.audioSha256, task.utterances, task.referenceAssetId, task.approvedQuoteRevision])));
      transition(task, task.autoGenerateVideo ? 'video_submitting' : 'preview_ready', { audioPreparedAt: new Date().toISOString(), voiceName: '我的专属声音', progress: 25 });
    }
    if (task.status === 'video_submitting') {
      const asset = read(task.referenceAssetId, 'assets');
      verified(task.audioFile, task.audioSha256); verified(asset.videoFile, asset.videoSha256);
      for (const [key, source, hash] of [['videoUpload', asset.videoFile, asset.videoSha256], ['audioUpload', task.audioFile, task.audioSha256]]) {
        if (!task[key] || Date.parse(task[key].expiresAt) <= Date.now() + 300000) { task[key] = await (options.uploadReferenceMedia || media.uploadReferenceMedia)(provider, file(source), hash); save(task); }
      }
      const response = await operation(task, 'video', (operationId) => provider.request('/bailian/api/v1/services/aigc/image2video/video-synthesis', {
        method: 'POST', operationId, headers: { ...ASYNC_HEADERS, 'X-DashScope-OssResourceResolve': 'enable' },
        body: { model: policy.model, input: { video_url: task.videoUpload.url, audio_url: task.audioUpload.url }, parameters: { video_extension: task.version >= EXTENDED_VERSION } } }), round(task.actualDurationSeconds * task.quote.videoCnyPerSecond));
      const taskId = provider.taskIdOf(response);
      if (!taskId) throw fail('reference_submission_unknown', '生成请求已发出但未取得任务编号，请查询原回执；不会重提。', { outcomeUnknown: true });
      transition(task, 'video_generating', { videoTaskId: taskId, progress: 40 });
    }
    if (task.status === 'video_generating') {
      const response = await provider.request(ROUTES.task(task.videoTaskId)), result = provider.normalizePoll(response);
      if (result.status === 'failed') {
        task.operations.video.rejected = true; save(task);
        throw fail('reference_video_failed', recordVideoFailure(task, response));
      }
      if (result.status !== 'completed') return;
      if (!result.videoUrl) throw fail('reference_result_missing', '原生成任务未返回视频地址，请继续查询原任务。');
      const source = `tasks/${task.id}/cloud.mp4`, base = `tasks/${task.id}/base.mp4`;
      if (!task.baseVideoFile) {
        await provider.download(result.videoUrl, file(source));
        await media.freezeDrivenVideo(file(source), verified(task.audioFile, task.audioSha256), file(base), task.actualDurationSeconds, options.ffmpegPath || 'ffmpeg');
        task.baseVideoFile = base; save(task);
      }
      transition(task, 'packaging', { progress: 70 });
    }
    if (task.status === 'packaging') {
      if (!task.packagingTaskId) {
        if (planned(task.captionStyleId) && !task.packagingPlan?.finalized) {
          const measured = await (options.analyzeNarration || vision.analyze)(file(task.baseVideoFile), file('layout-cache'), options.ffmpegPath || 'ffmpeg');
          task.packagingPlan = { ...packaging.buildPlan(task, measured, task.utterances, true, recentPackaging(task)), finalized: true }; save(task);
        }
        if (task.packagingPlan?.blocked) throw fail('reference_layout_crowded', '画面没有足够的字幕空间，或长句缺少可靠分词时间。原片已保留，请调整素材或字幕后重新本地包装；不会重新购买人物。');
        if (!task.musicSelected) {
          if (!task.musicTrackId) { const selected = await options.selectMusic?.({ durationSeconds: task.actualDurationSeconds }); task.musicTrackId = selected?.trackId || ''; task.musicNote = selected?.message || ''; }
          task.musicSelected = true; save(task);
        }
        const result = await options.packageVideo({ source_id: `digital_human_${task.id.slice(3)}`, input_video_path: file(task.baseVideoFile),
          title: task.title, confirmed_script: task.script, template_id: 'topic_fixed', caption_style_id: task.captionStyleId,
          cover_mode: task.engineCover && !task.sourceTaskId ? 'ai_design' : 'local_frame',
          emphasis_phrases: task.emphasisPhrases || [],
          ...(task.packagingPlan ? { narration_plan: task.packagingPlan } : {}),
          ...(task.version >= 4 ? { audio_profile: 'narration_v2' } : {}),
          prepared_transcript: { utterances: task.utterances, time_unit: 'ms', source_sha256: media.sha256(fs.readFileSync(file(task.baseVideoFile))) },
          ...(task.musicTrackId ? { music_track_id: task.musicTrackId } : {}) });
        if (!result?.task_id) throw fail('reference_packaging_unavailable', '人物视频已保留，包装服务暂未返回任务。');
        task.packagingTaskId = result.task_id; save(task);
      }
      // 渲染时内容引擎很忙，查询进度可能超时：这只说明还在做，过一会儿再查；连续超时太多次才算失败。
      let result;
      try { result = await options.queryPackaging(task.packagingTaskId); task.packagingQueryTimeouts = 0; }
      catch (error) {
        if (error.code !== 'CONTENT_ENGINE_REQUEST_TIMEOUT' || (task.packagingQueryTimeouts || 0) >= PACKAGING_QUERY_TIMEOUTS) throw error;
        task.packagingQueryTimeouts = (task.packagingQueryTimeouts || 0) + 1; save(task); return;
      }
      if (['failed', 'paused', 'cancelled', 'needs_attention', 'outcome_unknown'].includes(result?.status)) throw fail(result.error_code || 'reference_packaging_failed', result.error_message || '包装未完成，请继续处理；人物视频不会重新生成。', { outcomeUnknown: result.status === 'outcome_unknown' });
      if (result?.status === 'completed') {
        const generatedVideoId = result.generated_video_id || result.result?.generated_video_id || result.output?.generated_video_id;
        if (!generatedVideoId) throw fail('reference_result_missing', '成片编号尚未登记，请继续查询包装任务。');
        // Tasks from before automatic covers finish their own quoted cover request.
        if (task.includeCover && !task.sourceTaskId && !task.engineCover) {
          task.coverRequest = { revision: task.approvedQuoteRevision, requestId: randomUUID(), design: coverDesign(task, { title: task.title, style: task.quote.coverStyle, frameSeconds: 0 }) };
          task.autoCoverState = 'planned';
        }
        transition(task, 'completed', { generatedVideoId, progress: 100 });
        if (task.includeCover && !task.sourceTaskId && !task.engineCover) await automaticCover(task, false);
      }
    }
  }
  function schedule(id) {
    if (closed || held || global.__xiaoxiUpdateHold || active.has(id)) return active.get(id);
    // 算力: this video's AI calls are held under one job and charged only when it completes.
    const promise = withBillingJob(`dh:${id}`, 'digital_human', () => Promise.resolve().then(async () => {
      const task = read(id);
      if (task.status === 'completed' && ['planned', 'submitted'].includes(task.autoCoverState)) return automaticCover(task, true);
      if (!RUNNING.has(task.status)) return;
      try {
        await advance(task);
        if (read(id).status === 'completed') {
          void options.gatewayClient?.settleBillingJob?.(`dh:${id}`, 'succeeded');
          reportFeatureOutcome(options.logger, { module: 'digital_human', taskKind: 'digital_human', status: 'succeeded' });
        }
      }
      catch (error) {
        const resumeStatus = task.status;
        const code = String(error?.code || 'reference_step_failed');
        transition(task, error.outcomeUnknown ? 'outcome_unknown' : 'needs_attention', { resumeStatus, error: cleanMessage(error.message), errorCode: code });
        try {
          const measuredMs = Number.isFinite(error?.measuredMs) ? Math.round(error.measuredMs)
            : Number.isFinite(task.actualDurationSeconds) ? Math.round(task.actualDurationSeconds * 1000) : undefined;
          const maxMs = Number.isFinite(error?.maxMs) ? Math.round(error.maxMs)
            : Number.isFinite(task.quote?.maximumSeconds) ? Math.round(task.quote.maximumSeconds * 1000) : undefined;
          let audioBytes = Number.isFinite(error?.audioBytes) ? error.audioBytes : undefined;
          if (audioBytes === undefined && task.audioFile) {
            try { audioBytes = fs.statSync(file(task.audioFile)).size; } catch {}
          }
          const sampleRate = Number.isFinite(task.audioSampleRate) ? task.audioSampleRate
            : Number.isFinite(task.voiceDelivery?.sampleRate) ? task.voiceDelivery.sampleRate : undefined;
          const httpStatus = Number.isInteger(error?.status) ? error.status
            : Number.isInteger(error?.statusCode) ? error.statusCode : undefined;
          const upstreamCode = typeof error?.upstreamCode === 'string' && error.upstreamCode
            ? error.upstreamCode.slice(0, 80)
            : (task.videoFailure?.code ? String(task.videoFailure.code).slice(0, 80) : undefined);
          const payload = {
            stage: String(resumeStatus || ''),
            error_code: code,
            task_id: task.id,
            char_count: [...String(task.script || '')].length,
            ...(measuredMs !== undefined ? { measured_ms: measuredMs } : {}),
            ...(maxMs !== undefined ? { max_ms: maxMs } : {}),
            ...(audioBytes !== undefined ? { audio_bytes: audioBytes } : {}),
            ...(sampleRate !== undefined ? { sample_rate: sampleRate } : {}),
            ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
            ...(upstreamCode !== undefined ? { upstream_code: upstreamCode } : {}),
          };
          options.logger?.event?.('digital_human', 'task_failed', payload, { level: 'error', code });
        } catch {}
      }
    })).finally(() => active.delete(id));
    active.set(id, promise); void promise.catch(() => {}); return promise;
  }
  function validateEmphasis(value = [], script) {
    if (!Array.isArray(value) || value.length > 12 || value.some((text) => typeof text !== 'string' || !text.trim() || text.length > 24 || !script.includes(text))) throw fail('reference_emphasis_invalid', '强调短语须来自口播原文，每项最多24字，最多12项。');
    return [...new Set(value)];
  }
  // 成片中心：哪些成片是本人口播做的（可以免费换包装），以及按成片换一套新包装。
  // 新包装用同一段数字人视频和配音，只在本机重新配字幕、配色、镜头和花字，避开这个人最近用过的组合。
  const repackageable = () => ({ generatedVideoIds: records('tasks').filter((task) => task.status === 'completed' && task.generatedVideoId && task.baseVideoFile && task.utterances).map((task) => task.generatedVideoId) });
  async function repackageVideo(generatedVideoId) {
    const source = records('tasks').filter((task) => task.generatedVideoId === generatedVideoId && task.status === 'completed')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    if (!source) throw fail('reference_repackage_unavailable', '这条成片不是本人口播做的，不能换包装。');
    return repackage(source.id, { nextStyle: true });
  }
  async function repackage(id, input) {
    assertKeys(input, ['captionStyleId', 'emphasisPhrases', 'title', 'nextStyle', 'soundEffects']);
    const source = read(id);
    if (source.status !== 'completed' || !source.baseVideoFile || !source.utterances) throw fail('reference_repackage_unavailable', '请先完成当前口播，再更换模板。');
    if (input.nextStyle) {
      // Always the templates offered now: an older video moves on to the current set.
      const candidates = packaging.choose(source).candidates;
      input = { ...input, captionStyleId: candidates[(candidates.indexOf(source.captionStyleId) + 1) % candidates.length] };
    }
    if (input.soundEffects !== undefined && typeof input.soundEffects !== 'boolean') throw fail('reference_packaging_invalid', '音效设置无效。');
    if (!templates.templates.some((item) => item.id === input.captionStyleId)) throw fail('reference_caption_invalid', '请选择有效的网感模板。');
    verified(source.audioFile, source.audioSha256);
    const task = { ...source, id: `rh_${randomUUID()}`, version: (templates.templates.find((item) => item.id === input.captionStyleId)?.version || 1) >= 2 ? Math.max(4, source.version || 3) : source.version, sourceTaskId: id, packagingMode: 'manual', packagingPlan: undefined, soundEffects: input.soundEffects ?? source.soundEffects ?? true, captionStyleId: input.captionStyleId, includeCover: false, autoCoverState: undefined, coverError: undefined,
      emphasisPhrases: validateEmphasis(input.emphasisPhrases ?? source.emphasisPhrases, source.script), title: String(input.title || source.title).trim().slice(0, 24),
      packagingTaskId: '', generatedVideoId: '', coverQuote: undefined, coverRequest: undefined, createdAt: new Date().toISOString() };
    transition(task, 'packaging', { progress: 70 }); void schedule(task.id); return publicTask(task);
  }
  function coverDesign(task, value) {
    assertKeys(value, ['title', 'style', 'frameSeconds']);
    const title = String(value.title || '').trim();
    if (!title || title.length > 24 || !templates.coverStyles.some((item) => item.id === value.style)
        || !Number.isFinite(value.frameSeconds) || value.frameSeconds < 0 || value.frameSeconds >= task.actualDurationSeconds) throw fail('reference_cover_invalid', '请填写24字以内标题，选择封面风格及视频范围内的人物帧。');
    return { mode: 'full_design', aspect: '3:4', title, style: value.style, frame_seconds: value.frameSeconds };
  }
  async function coverFrame(id, seconds) {
    const task = read(id);
    if (!task.baseVideoFile || !Number.isFinite(seconds) || seconds < 0 || seconds >= task.actualDurationSeconds) throw fail('reference_cover_invalid', '请在已生成视频的时间范围内选择画面。');
    return { previewDataUrl: await media.framePreview(file(task.baseVideoFile), seconds, options.ffmpegPath || 'ffmpeg') };
  }
  // 封面取景：用没加字幕的数字人原片，并带上本机检测到的人脸范围（有缓存，不联网、不花钱）。
  async function coverSource(id) {
    const task = read(id);
    if (task.status !== 'completed' || !task.baseVideoFile) throw fail('reference_cover_invalid', '请先完成当前口播，再生成封面。');
    const measured = await (options.analyzeNarration || vision.analyze)(file(task.baseVideoFile), file('layout-cache'), options.ffmpegPath || 'ffmpeg').catch(() => null);
    return { path: file(task.baseVideoFile), face: measured?.portrait?.face || measured?.union || null, seconds: measured?.portrait?.seconds ?? 1 };
  }
  async function coverQuote(id, input) {
    const task = read(id);
    if (task.status !== 'completed') throw fail('reference_cover_not_ready', '请先完成口播，再制作AI封面。');
    const current = await options.getGeneratedVideo(task.generatedVideoId);
    const status = current.cover_status || current.coverStatus;
    const design = coverDesign(task, input);
    if (['submitted', 'outcome_unknown'].includes(status) || status === 'planned' && JSON.stringify(task.coverRequest?.design) !== JSON.stringify(design)) throw fail('reference_cover_pending', '原封面仍需处理，请先查询原任务或继续原方案。');
    const prices = await coverPricesOrBundled();
    if (!(prices?.imageUsd > 0 && prices.fxCnyPerUsd > 0)) throw fail('reference_cover_price_unavailable', '未取得有效封面报价，未提交生成。');
    task.coverQuote = { revision: randomUUID(), design, maximumCny: round(prices.imageUsd * prices.fxCnyPerUsd),
      estimatedCny: (prices.estimatedImageUsd || prices.imageUsd) * prices.fxCnyPerUsd,
      checkedAt: new Date().toISOString(), note: '1张AI整图，按美元公开价与预算汇率折算；实际扣费以账单为准。',
      ...(status === 'planned' ? { resumeRequestId: task.coverRequest.requestId } : {}) };
    save(task); return publicTask(task);
  }
  async function generateCover(id, revision, recover = false) {
    const task = read(id);
    if (task.status !== 'completed') throw fail('reference_cover_not_ready', '请先完成口播。');
    if (!recover) {
      const quote = task.coverQuote;
      if (!quote || revision !== quote.revision || !Number.isFinite(Date.parse(quote.checkedAt)) || Date.now() - Date.parse(quote.checkedAt) > 3600000) throw fail('reference_cover_confirmation_required', '请重新查看当前封面费用后确认。');
      if (task.coverRequest?.revision !== revision) {
        task.coverRequest = { revision, requestId: quote.resumeRequestId || randomUUID(), design: quote.design }; save(task);
      }
    }
    if (!task.coverRequest) throw fail('reference_cover_not_found', '尚无可恢复的封面请求。');
    const { requestId, design } = task.coverRequest;
    await options.generateCover(task.generatedVideoId, { ...design, request_id: requestId }, { recoverOnly: recover });
    return publicTask(task);
  }
  async function automaticCover(task, recover) {
    // Video completion is durable before the cover; never repeat paid video on a cover failure.
    try {
      if (!recover) {
        const reserve = task.quote?.coverReserveCny;
        const spent = Object.values(task.operations).reduce((sum, op) => sum + (op.reserveCny || 0), 0);
        if (!(reserve > 0) || round(spent + reserve) > task.approvedMaximumCny) throw fail('reference_budget_exceeded', '封面超出已确认费用，已停止；视频可直接下载。');
      }
      if (!task.coverRequest) return;
      if (recover) {
        const current = await options.getGeneratedVideo(task.generatedVideoId);
        const state = current.cover_status || current.coverStatus;
        const issue = current.cover_issue_message || current.coverIssueMessage;
        if (state === 'planned' && !issue) return;
        if (issue && state === 'planned') throw Error(issue);
      }
      await options.generateCover(task.generatedVideoId, { ...task.coverRequest.design, request_id: task.coverRequest.requestId }, { recoverOnly: recover });
      const result = await options.getGeneratedVideo(task.generatedVideoId);
      const state = result.cover_status || result.coverStatus;
      task.autoCoverState = state === 'completed' || state === 'ready' ? 'completed' : ['failed', 'cancelled', 'needs_attention'].includes(state) ? 'needs_attention' : state === 'planned' ? 'planned' : 'submitted';
      task.coverError = result.cover_issue_message || result.coverIssueMessage || '';
      save(task);
    } catch (error) {
      const code = String(error?.code || 'reference_cover_failed');
      task.autoCoverState = 'needs_attention'; task.coverError = cleanMessage(error.message || '封面未完成，可查询原请求，视频可直接下载。'); save(task);
      try {
        options.logger?.event?.('digital_human', 'auto_cover_failed', { error_code: code }, { level: 'error', code });
      } catch {}
    }
  }
  async function confirm(id, revision) {
    const task = read(id);
    if (task.status !== 'preview_ready' || !revision || revision !== task.previewRevision) throw fail('reference_confirmation_required', '请试听本次完整声音后，确认当前人物制作。');
    verified(task.audioFile, task.audioSha256); transition(task, 'video_submitting'); void schedule(id); return publicTask(task);
  }
  async function refresh(id) {
    const task = read(id);
    if (task.status === 'needs_attention' && task.operations?.video?.rejected && task.videoTaskId && !task.videoFailure) {
      const response = await provider.request(ROUTES.task(task.videoTaskId));
      if (provider.normalizePoll(response).status === 'failed') recordVideoFailure(task, response);
    }
    // Read-only recovery of a submitted operation. No new operation is admitted
    // by refreshing an unapproved draft or terminal cloud failure.
    if (task.status === 'outcome_unknown' && task.resumeStatus) transition(task, task.resumeStatus);
    await schedule(id); return publicTask(read(id));
  }
  async function resume(id) {
    const task = read(id);
    if (task.status !== 'needs_attention' || !task.resumeStatus || needsNewNarration(task) || Object.values(task.operations).some((op) => op.rejected)) throw fail('reference_resume_invalid', '请先处理配音或输入问题，再新建口播并确认费用；原任务与已有结果保留，不会重新购买。');
    if (task.resumeStatus === 'packaging' && task.packagingTaskId) {
      const result = await options.queryPackaging(task.packagingTaskId);
      if (['failed', 'paused', 'cancelled'].includes(result?.status)) task.packagingTaskId = '';
    }
    transition(task, task.resumeStatus); await schedule(id); return publicTask(read(id));
  }
  // Runs from a timer: whatever fails here (a folder locked by antivirus, a record of an unknown shape)
  // waits for the next tick and never escapes as an uncaught exception that ends the app.
  // 省电 (2026-11-19): this scan ran every 5 seconds and read and parsed every task ever made (about 4% of a
  // core on the development machine, more with a long history). A task file whose size and time have not
  // changed is not read again; only the few fields this scan needs are kept.
  const scanCache = new Map();
  function pendingCandidates() {
    const directory = file('tasks');
    if (!fs.existsSync(directory)) return [];
    const seen = new Set(), due = [];
    for (const name of fs.readdirSync(directory)) {
      const id = name.replace(/\.json$/u, '');
      if (!name.endsWith('.json') || !TASK_ID.test(id)) continue;
      seen.add(id);
      let stat; try { stat = fs.statSync(file(`tasks/${name}`)); } catch { continue; }
      let entry = scanCache.get(id);
      if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
        let task;
        try { task = read(id); }
        catch (error) {
          // A damaged record is still reported once, as records() does.
          const damaged = error instanceof SyntaxError || error?.code === 'reference_record_invalid';
          if (damaged && !unreadable.has(`tasks/${id}`)) {
            unreadable.add(`tasks/${id}`);
            try { diagnostics().event('digital_human', 'record_unreadable', { record_kind: 'tasks', error_code: error instanceof SyntaxError ? 'json_invalid' : String(error?.code || 'read_failed') }, { level: 'error', code: 'reference_record_unreadable' }); } catch { /* Reporting never ends the timer. */ }
          }
          continue;
        }
        entry = { mtimeMs: stat.mtimeMs, size: stat.size, due: RUNNING.has(task.status) || task.status === 'completed' && ['planned', 'submitted'].includes(task.autoCoverState) };
        scanCache.set(id, entry);
      }
      if (entry.due) due.push({ id });
    }
    for (const id of scanCache.keys()) if (!seen.has(id)) scanCache.delete(id);
    return due;
  }
  function pending() {
    try { if (!closed && !held && !global.__xiaoxiUpdateHold) for (const task of pendingCandidates()) void schedule(task.id); }
    catch (error) { try { diagnostics().event('digital_human', 'resume_scan_failed', { error_code: String(error?.code || error?.name || 'unknown') }, { level: 'warn', code: 'reference_resume_scan_failed' }); } catch { /* Reporting never ends the timer. */ } }
  }
  const timer = setInterval(pending, 5000); timer.unref?.();
  // 旧版本把「包装时查询进度超时」当成失败：这类任务启动时自动接着查结果（只是查询，不花钱）。
  function recoverPackagingTimeouts() {
    for (const task of records('tasks')) if (task.status === 'needs_attention' && task.errorCode === 'CONTENT_ENGINE_REQUEST_TIMEOUT' && task.resumeStatus === 'packaging' && task.packagingTaskId) {
      transition(task, 'packaging', { error: '', errorCode: '', packagingQueryTimeouts: 0 });
    }
  }
  // Finished just before the program closed: report it now (its run is still open on disk).
  function reportFinished() {
    for (const job of options.gatewayClient?.unsettledBillingJobs?.() || []) {
      const id = /^dh:(.+)$/u.exec(job)?.[1];
      try { if (id && !active.has(id) && read(id).status === 'completed') options.gatewayClient.settleBillingJob(job, 'succeeded'); } catch { /* deleted or unreadable: stays free */ }
    }
  }
  const startup = setTimeout(() => { try { if (!closed) { reportFinished(); recoverPackagingTimeouts(); } } catch { /* Tried again at the next start; never ends the app. */ } pending(); }, 0); startup.unref?.();
  return { capabilities, workspace, saveWorkspace, confirmConsent, scriptQuota, sourceStatus: sources.status, sourceConnect: sources.connect, sourceSearch: sources.search, sourceRead: sources.read, importVideo: admit(importVideo), assets: () => ({ items: records('assets').map(publicAsset) }),
    trainVoice: admit(trainVoice), voiceStatus: admit(voiceStatus), writeScript: admit(writeScript), create, quote: admit(quote), prepare: admit(prepare), confirm: admit(confirm), refresh: admit(refresh), resume: admit(resume), repackage: admit(repackage), repackageVideo: admit(repackageVideo), repackageable, coverFrame: admit(coverFrame), coverSource: admit(coverSource), coverQuote: admit(coverQuote), generateCover: admit(generateCover),
    list: () => ({ items: records('tasks').map(publicTask).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))) }), get: (id) => publicTask(read(id)),
    speechMedia: (id) => { const task = read(id); return { audioDataUrl: `data:audio/wav;base64,${fs.readFileSync(verified(task.audioFile, task.audioSha256)).toString('base64')}` }; },
    isBusy: () => active.size > 0 || admissions > 0,
    prepareForUpdate: () => { held = true; return { busy: active.size > 0 || admissions > 0 }; }, resumeAfterUpdate: () => { held = false; pending(); },
    close: async () => { closed = true; held = true; sources.close?.(); clearInterval(timer); clearTimeout(startup); while (active.size || admissions) { await Promise.allSettled([...active.values()]); if (admissions) await new Promise((resolve) => setTimeout(resolve, 10)); } } };
}
module.exports = { createReferenceHumanService, TASK_ID, ASSET_ID };
