const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReferenceHumanService } = require('./reference-human-service.cjs');
const { sha256 } = require('./reference-human-media.cjs');
const { price } = require('../shared/reference-human.json');
const { normalizePoll, taskIdOf } = require('./bailian-video-provider.cjs');
const { createProviderGatewayClient } = require('./provider-gateway-client.cjs');
const { createAutomaticVoiceClient } = require('./automatic-voice-client.cjs');
const { createDigitalHumanProvider } = require('./digital-human-provider.cjs');
const { parseSpeechStream } = require('./speech-stream.cjs');
const { isExpectedStop } = require('./digital-human-ipc.cjs');
const { createViralPipeline } = require('./viral-pipeline.cjs');
const costs = require('./reference-human-costs.cjs');
const packaging = require('../../remotion-packaging/narration-plan.cjs');

async function main() {
  const text = '先了解地面，再查看通道。', visual = { status: 'measured', union: { y: .2, bottom: .6 }, busy: false };
  // 2026-11-26：数字人一律用复刻本人爆款的红条标题，不再按稿件内容换版式
  for (const script of ['首先了解地面，然后检查通道，最后现场测试。', '先别比价格，不是越贵越好，而是看实际效果。', '这台机器很安静。']) {
    assert.equal(packaging.choose({ script }).templateId, 'redbar_v5');
    assert.equal(packaging.choose({ script }, { busy: true }).templateId, 'redbar_v5');
  }
  assert.equal(packaging.choose({ script: '这台机器很安静。', packagingMode: 'manual', captionStyleId: 'songti_v5' }).templateId, 'songti_v5', 'a manual choice is kept');
  assert.equal(packaging.buildPlan({ script: text }, { ...visual, busy: true }).motion, 'quiet');
  const crowded = packaging.buildPlan({ script: text }, { ...visual, union: { y: .1, bottom: .84 } });
  assert.equal(crowded.blocked, true);
  const upper = packaging.buildPlan({ script: text }, { ...visual, union: { y: .32, bottom: .72 } }, [{ text, startMs: 0, endMs: 4000 }]);
  assert.equal(upper.layout.showTitle, false); assert.ok(upper.layout.bottom < .32 * 1920);
  const shortText = '工厂买洗地机先别比价格';
  const lower = packaging.buildPlan({ script: shortText, emphasisPhrases: ['先别比价格'] }, { ...visual, union: { y: .32, bottom: .7375 } },
    [{ text: shortText, startMs: 0, endMs: 3300, words: [...shortText].map((text, i) => ({ text, startMs: i * 300, endMs: (i + 1) * 300 })) }]);
  assert.equal(lower.blocked, false); assert.equal(lower.layout.bottom, 1660, 'short pages keep the lower safe region instead of jumping above the head');
  assert.equal(lower.layout.left + lower.layout.width / 2, 540); assert.equal(lower.layout.align, 'center');
  assert.equal(lower.pages[1].text, '先别比价格'); assert.equal(lower.pages[1].emphasisMode, 'inline', 'tight space keeps readable emphasis without growing onto the face');
  assert.ok(lower.layout.top >= Math.ceil(.7375 * 1920) + 80); packaging.validatePlan(lower, lower.templateId);
  // v5 titles may lie over the hair, sized to the room above the face, and give way when there is none.
  const heading = packaging.buildPlan({ script: text, title: '工厂采购洗地机这些关键问题要注意，先试再谈价格', packagingMode: 'manual', captionStyleId: 'glow_v5' }, { ...visual, union: { y: 365 / 1920, bottom: .6 } });
  assert.equal(heading.layout.showTitle, true); assert.equal(heading.layout.titleRoom, 365 - 20 - 120);
  const tight = packaging.buildPlan({ script: text, title: '洗地机怎么选', packagingMode: 'manual', captionStyleId: 'glow_v5' }, { ...visual, union: { y: 230 / 1920, bottom: .6 } });
  assert.equal(tight.layout.showTitle, false, 'no room above the face: the title stays on the cover');
  const long = packaging.buildPlan({ script: text.repeat(10) }, visual, [{ text: text.repeat(10), startMs: 0, endMs: 30000 }]);
  assert.equal(long.pages.length, 1, 'no invented word timing'); assert.equal(long.blocked, true);
  const muted = packaging.buildPlan({ script: text, soundEffects: false }, visual, [{ text, startMs: 0, endMs: 4000 }]);
  assert.deepEqual(muted.soundEvents, []);
  const measured = costs.estimate('工厂买洗地机。', 45, price, { imageUsd: .2109, estimatedImageUsd: .0085, fxCnyPerUsd: 8 });
  assert.equal(measured.coverCny, .068);
  assert.equal(measured.maximumCny - measured.minimumCny, 15 * (.08 + 4.5 / 3600));
  const unknownReceipt = { actualDurationSeconds: 29.6, operations: { voice: { reused: true, response: { usage: { characters: 264 } } }, video: { reserveCny: 2.37 } } };
  assert.deepEqual(costs.usage(unknownReceipt), { settledCny: null, audioSeconds: 29.6, voiceCharacters: 264, voiceReused: true,
    operations: [{ stage: 'voice', state: 'reused' }, { stage: 'video', state: 'unknown' }] });
  assert.equal(costs.estimate('旧任务', 45, { videoCnyPerSecond: .08 }), undefined, 'old prices must not acquire invented historical usage');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxi-reference-check-'));
  const packageModes = [];
  const counts = { train: 0, voice: 0, video: 0, asr: 0, recover: 0, package: 0, enroll: 0, script: 0 };
  const enrollmentReceipts = new Map(); let loseEnrollmentReply = true;
  let voiceStatusQueries = 0, measuredSeconds = 3;
  const videoExtensions = [];
  let scriptReply = null;
  let interrupted = true, terminalFailure = false, musicAvailable = true, transcriptMismatch = false, service;
  const videoOperations = new Set();
  const source = path.join(root, 'input.mp4'), sound = path.join(root, 'prepared.wav');
  fs.writeFileSync(source, 'reference-fixture'); fs.writeFileSync(sound, 'voice-fixture');
  const utterances = [{ text: '测试口播。', start_time: 0, end_time: 3000 }];
  const loggedEvents = [];
  const options = {
    rootDir: root,
    logger: { event: (moduleName, action, payload, meta) => loggedEvents.push({ moduleName, action, payload, meta }) },
    readReferencePrices: async () => ({ ...price, checkedAt: new Date().toISOString() }),
    readCoverPrices: async () => ({ imageUsd: .2, fxCnyPerUsd: 8 }),
    getGeneratedVideo: async () => ({ cover_status: 'completed' }),
    generateCover: async () => {},
    referenceProvider: {
      capabilities: async () => ({ ready: true }), taskIdOf, normalizePoll,
      download: async (_, file) => fs.writeFileSync(file, 'video-result'),
      request: async (route, input) => {
        if (route.startsWith('/operations/')) {
          counts.recover++;
          const id = route.split('/').at(-1);
          if (enrollmentReceipts.has(id)) return enrollmentReceipts.get(id);
          assert.ok(videoOperations.has(id), 'recovery must request the submitted operation ID');
          return { output: { task_id: 'original-task' } };
        }
        if (route.endsWith('/customization')) {
          if (input.body.input.action === 'query_voice') return { output: { status: ++voiceStatusQueries === 1 ? 'DEPLOYING' : 'OK', target_model: 'cosyvoice-v3.5-flash' } };
          counts.enroll++;
          assert.equal(input.body.model, 'voice-enrollment');
          assert.equal(input.body.input.action, 'create_voice');
          assert.equal(input.body.input.target_model, 'cosyvoice-v3.5-flash');
          assert.equal(input.body.input.max_prompt_audio_length, undefined, 'use supplier default reference length; the old long-reference voice returned incomplete real narration');
          assert.ok(input.body.input.url.startsWith('oss://dashscope-instant/'));
          assert.equal(input.headers['X-DashScope-OssResourceResolve'], 'enable');
          const response = { output: { voice_id: 'cosyvoice-v3.5-flash-myvoice-fixture' } };
          enrollmentReceipts.set(input.operationId, response);
          if (loseEnrollmentReply) { loseEnrollmentReply = false; throw Object.assign(Error('enrollment connection lost'), { outcomeUnknown: true }); }
          return response;
        }
        if (route.endsWith('/SpeechSynthesizer')) {
          assert.ok(voiceStatusQueries >= 2, 'TTS must wait for voice approval');
          counts.voice++; assert.equal(input.body.model, 'cosyvoice-v3.5-flash');
          assert.equal(input.body.input.voice, 'cosyvoice-v3.5-flash-myvoice-fixture');
          assert.equal(Object.hasOwn(input.body.input, 'instruction'), false, 'default original delivery must omit the instruction field, matching the accepted voice');
          assert.equal(input.body.input.rate, 1);
          assert.ok(['测试口播。', '口播'.repeat(80), '口播'.repeat(225)].includes(input.body.input.text), 'delivery instructions never change the approved spoken script');
          return { output: { finish_reason: 'stop', audio: { url: 'https://example.com/voice.wav' } } };
        }
        if (route === '/narration/script-quota') return { quota: { status: 'available', remaining: 2 - counts.script } };
        if (route === '/narration/script') { counts.script++; assert.equal(input.timeoutMs, 420000, 'script wait covers one in-operation rewrite'); if (scriptReply) return scriptReply(input); return { ok: true, title: '如何选', script: '测试口播。', emphasisPhrases: ['口播'], quota: { remaining: 1 } }; }
        if (route.includes('recognize')) { counts.asr++; return { result: { utterances } }; }
        if (route.includes('image2video')) {
          assert.ok(!videoOperations.has(input.operationId), 'a video operation may only be submitted once');
          videoOperations.add(input.operationId); counts.video++; videoExtensions.push(input.body.parameters.video_extension);
          if (interrupted) { interrupted = false; throw Object.assign(new Error('connection lost'), { outcomeUnknown: true }); }
          return { output: { task_id: 'failed-cloud-task' } };
        }
        if (terminalFailure) return { output: { task_status: 'FAILED', code: 'DataInspectionFailed', message: 'Input data may contain inappropriate content.' } };
        return { output: { task_status: 'SUCCEEDED', video_url: 'https://example.com/result.mp4' } };
      },
    },
    referenceMedia: {
      prepareReference: async (file, directory) => {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'reference.mp4'), 'managed-video');
        fs.writeFileSync(path.join(directory, 'voice.wav'), 'managed-audio');
        fs.writeFileSync(path.join(directory, 'poster.jpg'), 'poster');
        return { seconds: 60, width: 720, height: 1280, sourceSha256: sha256(fs.readFileSync(file)), videoSha256: sha256(Buffer.from('managed-video')), audioSha256: sha256(Buffer.from('managed-audio')) };
      },
      freezeDrivenVideo: async (_, __, file) => fs.writeFileSync(file, 'frozen-video'),
    },
    uploadReferenceMedia: async () => ({ url: 'oss://dashscope-instant/fixture', expiresAt: new Date(Date.now() + 3600000).toISOString() }),
    voiceCloneClient: {
      list: async () => ({ items: [{ speakerId: 'S_owned', slotType: 'prepaid', trainable: true }] }),
      train: async ({ operationId }) => { counts.train++; return { speakerId: 'S_owned', usable: true, operationId }; },
      synthesize: async () => { counts.voice++; return { file: sound, audio_digest: sha256(fs.readFileSync(sound)) }; },
    },
    audioTools: {
      createAsrCopy: async ({ destination }) => { fs.writeFileSync(destination, 'recognition-copy'); return { sha256: sha256(Buffer.from('recognition-copy')) }; },
      freezeAudio: async ({ destination }) => { fs.writeFileSync(destination, 'frozen-voice'); return { sha256: sha256(Buffer.from('frozen-voice')) }; },
      measureAudio: async () => ({ seconds: measuredSeconds, sha256: sha256(Buffer.from('frozen-voice')) }),
      verifyTranscript: () => { if (transcriptMismatch) throw Object.assign(Error('incomplete narration'), { code: 'digital_human_transcript_mismatch' }); return { alignedUtterances: utterances }; },
    },
    analyzeNarration: async () => ({ status: 'measured', coverage: 1, union: { y: .2, bottom: .6 }, busy: false }),
    selectMusic: async () => musicAvailable ? { trackId: 'music_track_owned' } : { status: 'unavailable' },
    packageVideo: async (payload) => { counts.package++; assert.ok(['moving_pill', 'layered_v1', 'layered_v2', 'layered_v3', 'layered_v4', 'impact_v4', 'minimal_v4', 'rise_v5', 'kinetic_v5', 'glow_v5', 'redbar_v5', 'tagline_v5', 'songti_v5'].includes(payload.caption_style_id)); assert.equal(payload.audio_profile, 'narration_v2'); assert.ok(['ai_design', 'local_frame'].includes(payload.cover_mode)); packageModes.push(payload.cover_mode); assert.equal(payload.music_track_id, 'music_track_owned'); return { task_id: 'packaging-1' }; },
    queryPackaging: async () => ({ status: 'completed', result: { generated_video_id: 'generated_video_test' } }),
  };
  try {
    service = createReferenceHumanService(options);
    const asset = await service.importVideo(source);
    assert.equal((await service.importVideo(source)).id, asset.id, 'same reference is reused');
    assert.equal(service.assets().items.length, 1, 'directory and metadata must not duplicate assets');
    const draft = service.create({ referenceAssetId: asset.id, script: '测试口播。', captionStyleId: 'moving_pill' });
    await assert.rejects(service.prepare(draft.id, 'not-confirmed'), { code: 'reference_quote_confirmation_required' });
    assert.equal(counts.voice + counts.video + counts.asr, 0, 'draft and price inspection cannot call paid services');
    const analyzer = options.analyzeNarration;
    options.analyzeNarration = async () => ({ ...visual, union: { y: .1, bottom: .84 } });
    const blocked = service.create({ referenceAssetId: asset.id, script: '测试口播。' });
    await assert.rejects(service.quote(blocked.id), { code: 'reference_layout_crowded' });
    assert.equal(counts.voice + counts.video + counts.asr, 0, 'crowded framing stops before paid requests');
    options.analyzeNarration = analyzer;
    await service.trainVoice({ assetId: asset.id, speakerId: 'S_owned', customerConsent: true });
    const quoted = await service.quote(draft.id);
    const beforeExpired = { ...counts }, nowForQuote = Date.now;
    try {
      Date.now = () => nowForQuote() + 2 * 86400000;
      await assert.rejects(service.prepare(draft.id, quoted.quoteRevision), { code: 'reference_price_unavailable' });
      assert.deepEqual(counts, beforeExpired);
    } finally { Date.now = nowForQuote; }
    musicAvailable = false;
    await assert.rejects(service.prepare(draft.id, quoted.quoteRevision), { code: 'reference_music_not_ready' });
    const staleMusicDraft = service.create({ referenceAssetId: asset.id, script: '测试口播。', musicTrackId: 'music_track_removed' });
    const staleMusicQuote = await service.quote(staleMusicDraft.id);
    await assert.rejects(service.prepare(staleMusicDraft.id, staleMusicQuote.quoteRevision), { code: 'reference_music_not_ready' });
    assert.equal(counts.voice + counts.video + counts.asr, 0, 'missing music stops before paid preparation');
    musicAvailable = true;
    await service.prepare(draft.id, quoted.quoteRevision);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    const preview = service.get(draft.id); assert.equal(preview.status, 'preview_ready');
    await assert.rejects(service.confirm(draft.id, 'old-preview'), { code: 'reference_confirmation_required' });
    await service.confirm(draft.id, preview.previewRevision);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(draft.id).status, 'outcome_unknown');
    assert.match(service.get(draft.id).error, /connection lost/u, 'terminal error must not be cleared by transition');
    await service.close();
    service = createReferenceHumanService(options);
    await service.refresh(draft.id);
    assert.equal(service.get(draft.id).status, 'completed');
    assert.equal(counts.video, 1, 'restart recovers original receipt, never reposts');
    assert.equal(counts.voice, 1, 'restart reuses paid audio');
    assert.equal(counts.asr, 1); assert.equal(counts.recover, 1); assert.equal(counts.package, 1);
    terminalFailure = true;
    const failing = service.create({ referenceAssetId: asset.id, script: '测试口播。', captionStyleId: 'bold_yellow' });
    const failureQuote = await service.quote(failing.id);
    await service.prepare(failing.id, failureQuote.quoteRevision);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    await service.confirm(failing.id, service.get(failing.id).previewRevision);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(failing.id).status, 'needs_attention');
    assert.match(service.get(failing.id).error, /DataInspectionFailed/u);
    assert.match(service.get(failing.id).error, /换一段背景简单的正面讲话视频/u, '客户看得懂、照着能做：换视频');
    assert.equal(service.get(failing.id).videoFailure.code, 'DataInspectionFailed');
    const failedPath = path.join(root, 'reference', 'tasks', `${failing.id}.json`);
    const failedRecord = JSON.parse(fs.readFileSync(failedPath)); delete failedRecord.videoFailure;
    fs.writeFileSync(failedPath, JSON.stringify(failedRecord));
    const callsBeforeRefresh = counts.video;
    await service.refresh(failing.id);
    assert.equal(service.get(failing.id).videoFailure.code, 'DataInspectionFailed');
    assert.equal(counts.video, callsBeforeRefresh, 'terminal failure details use GET only');
    assert.equal(service.get(failing.id).canResume, false);
    assert.equal(counts.video, 2, 'one POST per explicitly approved task, no automatic retry');
    const newSource = path.join(root, 'new-person.mp4'); fs.writeFileSync(newSource, 'new reference');
    const automaticAsset = await service.importVideo(newSource);
    const automaticDraft = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const automaticQuote = await service.quote(automaticDraft.id);
    assert.equal(automaticQuote.quote.enrollmentReserveCny, 0);
    await assert.rejects(service.prepare(automaticDraft.id, automaticQuote.quoteRevision), { code: 'voice_clone_consent_required' });
    assert.equal(counts.enroll, 0);
    await service.prepare(automaticDraft.id, automaticQuote.quoteRevision, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(automaticDraft.id).status, 'outcome_unknown');
    await service.close(); service = createReferenceHumanService(options);
    await service.refresh(automaticDraft.id);
    assert.equal(service.get(automaticDraft.id).status, 'preview_ready');
    assert.equal(counts.enroll, 1, 'restart must recover the original voice without another enrollment');
    const savedPerson = service.assets().items.find((a) => a.id === automaticAsset.id);
    assert.equal(savedPerson.voice.usable, true); assert.equal(savedPerson.voice.voiceId, undefined, 'provider ID stays behind the main process');
    const nextDraft = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。', captionStyleId: 'moving_pill' });
    const nextQuote = await service.quote(nextDraft.id); assert.equal(nextQuote.quote.enrollmentReserveCny, 0);
    terminalFailure = false;
    await service.prepare(nextDraft.id, nextQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(nextDraft.id).status, 'completed', 'one confirmed generation continues through video and packaging'); assert.equal(counts.enroll, 1, 'next narration reuses the person voice');
    const paidBeforeRepackage = { voice: counts.voice, asr: counts.asr, video: counts.video };
    const restyled = await service.repackage(nextDraft.id, { captionStyleId: 'layered_v1', emphasisPhrases: ['口播'] });
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(restyled.id).status, 'completed');
    assert.notEqual(restyled.id, nextDraft.id);
    assert.equal(service.get(nextDraft.id).captionStyleId, 'moving_pill', 'restyling preserves the original history');
    assert.deepEqual({ voice: counts.voice, asr: counts.asr, video: counts.video }, paidBeforeRepackage, 'local restyling must never repeat cloud work');
    let cycled = nextDraft;
    for (const style of ['redbar_v5', 'tagline_v5', 'songti_v5', 'rise_v5']) {
      cycled = await service.repackage(cycled.id, { nextStyle: true });
      while (service.isBusy()) await new Promise(resolve => setTimeout(resolve, 5));
      cycled = service.get(cycled.id);
      assert.equal(cycled.status, 'completed'); assert.equal(cycled.captionStyleId, style);
      assert.equal(cycled.includeCover, false, 'changing style cannot purchase a cover');
      assert.deepEqual(cycled.packagingPlan, service.get(cycled.id).packagingPlan, 'saved plan is deterministic');
    }
    assert.deepEqual({ voice: counts.voice, asr: counts.asr, video: counts.video }, paidBeforeRepackage);
    // 成片中心「换个包装 · 免费」：按成片找到本人口播任务，换一套和上一条不同的包装，不重复任何付费步骤
    const finishedVideo = service.get(cycled.id).generatedVideoId;
    assert.ok(service.repackageable().generatedVideoIds.includes(finishedVideo));
    const fresh = await service.repackageVideo(finishedVideo);
    while (service.isBusy()) await new Promise(resolve => setTimeout(resolve, 5));
    const freshTask = service.get(fresh.id);
    const taskFile = path.join(root, 'reference/tasks', fresh.id + '.json');
    const stored = JSON.parse(fs.readFileSync(taskFile));
    stored.quote.extra = { token: 'fixture-private' };
    stored.packagingPlan.variant.extra = 'fixture-private';
    stored.referenceSource = { platform: 'manual', title: '参考', metrics: { likes: 2, extra: 'fixture-private' } };
    stored.coverQuote = { revision: 'saved', design: { title: '封面', extra: 'fixture-private' } };
    stored.coverRequest = { design: stored.coverQuote.design };
    fs.writeFileSync(taskFile, JSON.stringify(stored));
    const visible = service.get(fresh.id);
    assert.doesNotMatch(JSON.stringify(visible), /fixture-private/);
    assert.equal(visible.referenceSource.metrics.likes, 2);
    assert.equal(visible.coverRequest.design.title, '封面');
    assert.deepEqual(visible.quote, freshTask.quote);
    assert.deepEqual(visible.packagingPlan, freshTask.packagingPlan);
    assert.equal(JSON.parse(fs.readFileSync(taskFile)).packagingPlan.variant.extra, 'fixture-private');
    assert.equal(freshTask.status, 'completed'); assert.notEqual(freshTask.captionStyleId, cycled.captionStyleId);
    assert.notDeepEqual(freshTask.packagingPlan.variant, service.get(cycled.id).packagingPlan.variant, '新包装和上一条组合不同');
    assert.deepEqual({ voice: counts.voice, asr: counts.asr, video: counts.video }, paidBeforeRepackage);
    await assert.rejects(service.repackageVideo('generated_video_00000000000000000000000000000000'), { code: 'reference_repackage_unavailable' });
    // 渲染时查询进度超时只说明内容引擎在忙：任务继续等，不判失败，之后查到结果就完成
    const realQuery = options.queryPackaging;
    let timedOut = false, allowCompletion = false;
    options.queryPackaging = async (...args) => {
      if (!timedOut) {
        timedOut = true;
        throw Object.assign(Error('timeout'), { code: 'CONTENT_ENGINE_REQUEST_TIMEOUT' });
      }
      return allowCompletion ? realQuery(...args) : { status: 'processing' };
    };
    const patient = await service.repackageVideo(finishedVideo);
    while (service.isBusy()) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(timedOut, 'the timeout was exercised before checking the intermediate state');
    assert.equal(service.get(patient.id).status, 'packaging', '查询超时不判失败');
    allowCompletion = true;
    for (let i = 0; i < 300 && service.get(patient.id).status !== 'completed'; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(service.get(patient.id).status, 'completed', '内容引擎空下来后查到结果就完成');
    options.queryPackaging = realQuery;
    // 旧版本误判成失败的任务：重新启动时自动接着查结果
    const misjudgedPath = path.join(root, 'reference', 'tasks', `${patient.id}.json`);
    fs.writeFileSync(misjudgedPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(misjudgedPath, 'utf8')), status: 'needs_attention', resumeStatus: 'packaging', errorCode: 'CONTENT_ENGINE_REQUEST_TIMEOUT', error: '超时' }));
    await service.close(); service = createReferenceHumanService(options);
    for (let i = 0; i < 100 && service.get(patient.id).status !== 'completed'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(service.get(patient.id).status, 'completed');
    assert.deepEqual({ voice: counts.voice, asr: counts.asr, video: counts.video }, paidBeforeRepackage, '查询和找回都不花钱');
    await assert.rejects(service.repackage(nextDraft.id, { captionStyleId: 'impact_v1', emphasisPhrases: ['虚构卖点'] }), { code: 'reference_emphasis_invalid' });
    let coverState = '', coverCalls = [];
    options.getGeneratedVideo = async () => ({ cover_status: coverState });
    options.readCoverPrices = async () => ({ imageUsd: .2, fxCnyPerUsd: 8 });
    options.generateCover = async (id, design, control) => { coverCalls.push({ id, design, control }); };
    const coverDesign = { title: '测试口播', style: 'paper', frameSeconds: 1 };
    const coverQuote = await service.coverQuote(nextDraft.id, coverDesign);
    await assert.rejects(service.generateCover(nextDraft.id, 'stale-quote'), { code: 'reference_cover_confirmation_required' });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2 * 86400000;
      await assert.rejects(service.generateCover(nextDraft.id, coverQuote.coverQuote.revision), { code: 'reference_cover_confirmation_required' });
      assert.equal(coverCalls.length, 0);
    } finally { Date.now = realNow; }
    await service.generateCover(nextDraft.id, coverQuote.coverQuote.revision);
    await service.generateCover(nextDraft.id, undefined, true);
    assert.equal(coverCalls[1].control.recoverOnly, true, 'query must pass the non-purchasing boundary to the sidecar');
    coverState = 'planned';
    const refreshedCoverQuote = await service.coverQuote(nextDraft.id, coverDesign);
    await service.generateCover(nextDraft.id, refreshedCoverQuote.coverQuote.revision);
    assert.equal(coverCalls[0].design.request_id, coverCalls[2].design.request_id, 'explicit continuation after local preparation failure reuses the original request');
    coverState = 'submitted';
    await assert.rejects(service.coverQuote(nextDraft.id, coverDesign), { code: 'reference_cover_pending' });
    const scriptInput = { referenceAssetId: automaticAsset.id, industry: '清洁设备', business: '实际产品资料' };
    const referenceSource = { platform: 'manual', title: '选型参考', body: '选型要看地面', url: '' };
    const [scriptA, scriptB] = await Promise.all([
      service.writeScript({ ...scriptInput, referenceSource: { ...referenceSource, collectedAt: '2026-10-15T00:00:00Z' } }),
      service.writeScript({ ...scriptInput, referenceSource: { ...referenceSource, collectedAt: '2026-10-15T00:01:00Z', metrics: { likes: 2 } } }),
    ]);
    assert.deepEqual(scriptA, scriptB); assert.equal(counts.script, 1, 'same brief reuses its script receipt');
    assert.equal(scriptA.originality.passed, true, 'a reference-based script carries its originality check');
    counts.script++;
    const replayedScript = await service.writeScript({ ...scriptInput, referenceSource });
    assert.equal(replayedScript.quota.remaining, 0, 'a replay refreshes quota instead of restoring its old receipt balance');
    assert.equal(counts.script, 2, 'quota refresh never sends another writing request');
    const intent = 'e57a06f7-700d-44ca-8a13-6707c58683ac';
    await Promise.all([service.writeScript({ ...scriptInput, generationIntentId: intent }), service.writeScript({ ...scriptInput, generationIntentId: intent })]);
    assert.equal(counts.script, 3, 'explicit new direction creates exactly one new operation');
    await service.writeScript({ ...scriptInput, generationIntentId: intent, recoverOnly: true });
    assert.equal(counts.script, 3, 'recover only must replay, even when quota is exhausted');
    await assert.rejects(service.writeScript({ ...scriptInput, business: '变更', generationIntentId: intent }), { code: 'reference_script_intent_changed' });
    await assert.rejects(service.writeScript({ ...scriptInput, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683ad', recoverOnly: true }), { code: 'reference_script_not_submitted' });
    assert.equal(counts.script, 3, 'missing receipt never becomes a paid retry');
    const linkIntent = 'e57a06f7-700d-44ca-8a13-6707c58683ae';
    const linkInput = { ...scriptInput, generationIntentId: linkIntent, referenceSource: { platform: 'xiaohongshu', title: '选型参考', url: 'https://www.xiaohongshu.com/explore/test', body: '' } };
    let reads = 0;
    const linkOptions = { ...options, narrationSources: { validateReference: require('./narration-sources.cjs').validateReference, read: async () => { reads++; return { ...linkInput.referenceSource, body: '实际取得的参考正文' }; }, close: async () => {} } };
    const linkService = createReferenceHumanService(linkOptions);
    await linkService.writeScript(linkInput);
    await linkService.close();
    const offlineService = createReferenceHumanService({ ...linkOptions, narrationSources: { ...linkOptions.narrationSources, read: async () => { throw Error('browser offline'); } } });
    await offlineService.writeScript({ ...linkInput, recoverOnly: true });
    assert.equal(reads, 1, 'recovery must not reopen the platform or refetch mutable source text');
    assert.equal(counts.script, 4, 'offline recovery does not buy another script');
    await offlineService.close();
    const originalBytes = fs.readFileSync(path.join(root, 'reference/tasks', nextDraft.id + '.json'));
    const remake = service.create({ referenceAssetId: automaticAsset.id, script: '改稿重做', remakeOfTaskId: nextDraft.id });
    assert.equal(remake.remakeOfTaskId, nextDraft.id); assert.equal(remake.sourceTaskId, undefined);
    assert.equal(remake.quoteRevision, undefined); assert.equal(remake.audioPrepared, false);
    assert.deepEqual(fs.readFileSync(path.join(root, 'reference/tasks', nextDraft.id + '.json')), originalBytes, 'remake preserves original receipt and media pointers');
    const workspace = { preferences: { referenceAssetId: automaticAsset.id, captionStyleId: 'impact_v3' }, draft: { referenceAssetId: automaticAsset.id, script: '未完成草稿' }, pendingScript: { ...scriptInput, generationIntentId: intent } };
    service.saveWorkspace(workspace);
    const reopened = createReferenceHumanService(options);
    assert.deepEqual(reopened.workspace(), workspace, 'preferences and input survive service restart');
    const workspaceFile = path.join(root, 'reference', 'workspace.json');
    const stale = JSON.stringify({ ...workspace, draft: { ...workspace.draft, providerToken: 'fixture-private' } });
    fs.writeFileSync(workspaceFile, stale);
    assert.throws(() => reopened.workspace(), error => error.code === 'reference_workspace_invalid');
    assert.equal(fs.readFileSync(workspaceFile, 'utf8'), stale);
    service.saveWorkspace(workspace);
    await reopened.writeScript({ ...scriptInput, generationIntentId: intent, recoverOnly: true });
    assert.equal(counts.script, 4, 'restart recovery reuses original receipt');
    await reopened.close();
    {
      // 1.2.90 客户电脑：一条损坏的任务记录（JSON 里有控制字符）让 5 秒一次的续跑定时器抛错，整个软件崩溃。
      // 现在跳过这条，其他记录照常列出，原文件不动。
      const broken = path.join(root, 'reference/tasks', 'rh_00000000-0000-4000-8000-000000000000.json');
      fs.writeFileSync(broken, '{"id":"rh_00000000-0000-4000-8000-000000000000","script":"坏\u0001掉"}');
      const tolerant = createReferenceHumanService(options);
      const listed = tolerant.list().items.map((item) => item.id);
      assert.ok(listed.includes(nextDraft.id), 'other tasks still listed');
      assert.ok(!listed.includes('rh_00000000-0000-4000-8000-000000000000'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(fs.readFileSync(broken, 'utf8').includes('\u0001'), true, 'the damaged file is left as it was');
      await tolerant.close(); fs.rmSync(broken);
    }
    // Upgrade fixture: reopening the task and reusing its pre-upgrade source are independent boundaries.
    {
      const taskPath = path.join(root, 'reference/tasks', nextDraft.id + '.json');
      const legacy = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
      const url = 'https://www.xiaohongshu.com/explore/old?xsec_source=pc_search';
      const body = '升级前已取得的正文，选型时先看地面。';
      legacy.referenceSource = { platform: 'xiaohongshu', title: '旧参考', body, url: url + '&xsec_token=legacy-signature' };
      fs.writeFileSync(taskPath, JSON.stringify(legacy));
      fs.writeFileSync(workspaceFile, JSON.stringify({ ...workspace, taskId: legacy.id, draft: { referenceSource: legacy.referenceSource } }));
      const restored = service.workspace();
      const opened = service.get(legacy.id);
      let posted;
      scriptReply = request => {
        posted = request.body;
        return { ok: true, title: '选型', script: '先了解设备的使用环境。' };
      };
      const written = await service.writeScript({ ...scriptInput, referenceSource: legacy.referenceSource });
      assert.equal(opened.referenceSource.body, body);
      assert.equal(posted.reference.body, body);
      assert.equal(restored.draft.referenceSource.url, url);
      assert.equal(opened.referenceSource.url, url);
      assert.equal(posted.reference.url, url);
      assert.equal(written.referenceSource.body, body);
      assert.doesNotMatch(JSON.stringify([opened, posted, written]), /xsec_token|legacy-signature/);
      // The pre-upgrade content-keyed journal used the signed URL in both hashes.
      const hash = value => sha256(Buffer.from(JSON.stringify(value)));
      const oldBody = { ...posted, reference: { ...posted.reference, url: legacy.referenceSource.url } };
      const scripts = path.join(root, 'reference/scripts');
      const oldKey = hash(['included_script_v2', oldBody]);
      const journal = { id: 'legacy-operation', body: oldBody, requestHash: hash(oldBody), reference: legacy.referenceSource,
        response: { ok: true, title: '旧回执', script: '之前已经生成的稿件。' } };
      fs.writeFileSync(path.join(scripts, oldKey + '.json'), JSON.stringify(journal));
      scriptReply = () => assert.fail('reopening an old receipt must not post again');
      const replay = await service.writeScript({ ...scriptInput, referenceSource: opened.referenceSource });
      assert.equal(replay.script, journal.response.script);
      assert.equal(replay.referenceSource.url, url);
      const oldIntent = 'bf28f667-2a2a-4a9a-b9f8-030740b0fb22';
      const ref = legacy.referenceSource;
      journal.identity = hash([scriptInput.referenceAssetId, scriptInput.industry, scriptInput.business,
        [ref.platform, ref.title, ref.body, ref.url], null, null, null, null]);
      fs.writeFileSync(path.join(scripts, hash(['included_script_v3', oldIntent]) + '.json'), JSON.stringify(journal));
      assert.equal((await service.writeScript({ ...scriptInput, generationIntentId: oldIntent, referenceSource: opened.referenceSource })).script,
        journal.response.script);
    }
    // 仿写稿原创度：旧版云端照抄也能标出来；云端两次都不达标时停下，不重发、不再扣额度
    const viral = { platform: 'douyin', title: '物业经理别再招保洁了', body: '物业经理千万别再招保洁了，一台洗地机顶六个人，一年省下二十万人工', url: '' };
    scriptReply = () => ({ ok: true, title: '照抄', script: '物业经理千万别再招保洁了，一台洗地机顶六个人。', emphasisPhrases: [], structure: [{ part: '钩子', method: '反常识开头' }] });
    const copiedScript = await service.writeScript({ ...scriptInput, referenceSource: viral, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b1' });
    assert.equal(copiedScript.originality.passed, false);
    assert.deepEqual(copiedScript.structure, [{ part: '钩子', method: '反常识开头' }]);
    scriptReply = () => { throw Object.assign(new Error('服务未完成请求：script_not_original'), { code: 'digital_human_provider_error', status: 422, outcomeUnknown: false }); };
    const rejectedIntent = 'e57a06f7-700d-44ca-8a13-6707c58683b2', before = counts.script;
    await assert.rejects(service.writeScript({ ...scriptInput, referenceSource: viral, generationIntentId: rejectedIntent }), /这条不适合仿写/);
    await assert.rejects(service.writeScript({ ...scriptInput, referenceSource: viral, generationIntentId: rejectedIntent }), { code: 'reference_script_rejected' });
    assert.equal(counts.script, before + 1, 'an unoriginal result is never re-posted');
    // 润色自己写的稿（用户 2026-12-03）：原稿作为 manual 参考发出，不带时长，不比原创度；没上传视频也能润色；云端没改好的问题带回
    let polishBody = null;
    scriptReply = (input) => { polishBody = input.body; return { ok: true, title: '洗地机卖了一千多台', script: '今年夏天我们卖了一千二百八十台洗地机。', emphasisPhrases: [], problems: ['正文里不能有英文字母：ABC'] }; };
    const own = { platform: 'manual', title: '', body: '今年夏天我们卖了1280台ABC洗地机🎉', url: '' };
    const polishedScript = await service.writeScript({ ...scriptInput, referenceAssetId: '', mode: 'polish', referenceSource: own, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683c9' });
    assert.deepEqual([polishBody.mode, polishBody.targetSeconds, polishBody.reference.body], ['polish', undefined, own.body], 'the customer draft goes out whole, without a length target');
    assert.deepEqual([polishedScript.script, polishedScript.originality, polishedScript.problems], ['今年夏天我们卖了一千二百八十台洗地机。', undefined, ['正文里不能有英文字母：ABC']]);
    for (const broken of [{ referenceSource: { ...own, body: ' ' } }, { targetSeconds: 45 }, { libraryId: 'abc' }, { avoidTitles: ['标题'] }, { referenceSource: { ...own, url: 'https://example.com/a' } }])
      await assert.rejects(service.writeScript({ ...scriptInput, mode: 'polish', referenceSource: own, ...broken }), { code: /reference_script_(mode|seconds|library)_invalid/ });
    // 文案库仿写：只发文案库 ID 和时长，原文由云端补；时长不能超过本人视频（留 3 秒）；云端没改好的问题原样带回
    let libraryBody = null;
    scriptReply = (input) => { libraryBody = input.body; return { ok: true, title: '夜班车间没人扫', script: '你敢信吗？夜里车间一个人没有。', emphasisPhrases: [], originality: { overlapRatio: 0.04, limit: 0.15, attempts: 2 }, problems: ['正文只有14个字，太短，需要162—193个字'], estimatedSeconds: 4 }; };
    const libraryInput = { ...scriptInput, libraryId: '7689829090550975795', targetSeconds: 45, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b3' };
    const rewritten = await service.writeScript(libraryInput);
    assert.deepEqual(libraryBody, { targetSeconds: 45, topic: '清洁设备', productFacts: '实际产品资料', libraryId: '7689829090550975795' }, '客户端不发原文');
    assert.deepEqual([rewritten.libraryId, rewritten.targetSeconds, rewritten.originality.passed, rewritten.originality.attempts], ['7689829090550975795', 45, true, 2]);
    assert.match(rewritten.problems[0], /太短/);
    assert.equal(rewritten.estimatedSeconds, 4, 'how long a short draft reads reaches the page');
    // 选 60 秒就按 60 秒写：画面会接长，不再按视频长度扣余量
    await service.writeScript({ ...libraryInput, targetSeconds: 60, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b4' });
    assert.equal(libraryBody.targetSeconds, 60);
    const posted = counts.script;
    await assert.rejects(service.writeScript({ ...libraryInput, targetSeconds: 50 }), { code: 'reference_script_seconds_invalid' });
    await assert.rejects(service.writeScript({ ...libraryInput, libraryId: '../x' }), { code: 'reference_script_library_invalid' });
    await assert.rejects(service.writeScript({ ...libraryInput, referenceSource: viral }), { code: 'reference_script_library_invalid' }, '不能一边用文案库一边塞原文');
    await assert.rejects(service.writeScript({ ...libraryInput, targetSeconds: undefined }), { code: 'reference_script_seconds_invalid' });
    assert.equal(counts.script, posted, '超长或不合法的请求不提交、不扣额度');
    // 还没上传本人视频也能先仿写；60 秒照写，出片前再核对视频长度
    await service.writeScript({ ...libraryInput, referenceAssetId: undefined, targetSeconds: 60, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b6' });
    assert.equal(libraryBody.targetSeconds, 60);
    assert.equal(counts.script, posted + 1);
    // 视频不够选的时长：不提交、不扣额度
    const personFile = path.join(root, 'reference', 'assets', `${automaticAsset.id}.json`);
    const original = fs.readFileSync(personFile, 'utf8');
    fs.writeFileSync(personFile, JSON.stringify({ ...JSON.parse(original), seconds: 46.7 }));
    await service.writeScript({ ...libraryInput, targetSeconds: 60, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b7' });
    assert.equal(libraryBody.targetSeconds, 60, '46.7 秒的视频也能写 60 秒：画面会自动接长');
    fs.writeFileSync(personFile, JSON.stringify({ ...JSON.parse(original), seconds: 12 }));
    await service.writeScript({ ...libraryInput, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b8' });
    assert.equal(libraryBody.targetSeconds, 45, '读 12 秒也能写 45 秒的稿子，不再扣掉视频余量');
    // 没选时长的写稿（爆款链接一键出片）不随本人视频长短变化，按 45 秒写。
    await service.writeScript({ ...scriptInput, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683c5' });
    assert.equal(libraryBody.targetSeconds, 45, 'a write with no chosen length is 45 seconds');
    fs.writeFileSync(personFile, JSON.stringify({ ...JSON.parse(original), seconds: 9.5 }));
    await assert.rejects(service.writeScript({ ...libraryInput, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683ba' }), { code: 'reference_video_short' }, '不到 10 秒的视频不写稿');
    assert.equal(counts.script, posted + 4);
    fs.writeFileSync(personFile, original);
    // 换一篇：把模式和这张卡片写过的标题交给云端，原文仍由云端按 ID 补
    await service.writeScript({ ...libraryInput, mode: 'structure', avoidTitles: [' 夜班车间没人扫 '], generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b9' });
    assert.deepEqual([libraryBody.mode, libraryBody.avoidTitles, libraryBody.reference], ['structure', ['夜班车间没人扫'], undefined]);
    for (const bad of [{ mode: 'random' }, { avoidTitles: 'x' }, { avoidTitles: [''] }, { avoidTitles: Array(11).fill('t') }])
      await assert.rejects(service.writeScript({ ...libraryInput, ...bad }), { code: 'reference_script_mode_invalid' });
    await assert.rejects(service.writeScript({ ...scriptInput, mode: 'structure' }), { code: 'reference_script_mode_invalid' }, '换一篇只用于文案库');
    assert.equal(counts.script, posted + 5);
    scriptReply = () => { throw Object.assign(new Error('服务未完成请求：viral_library_item_missing'), { code: 'digital_human_provider_error', status: 404, outcomeUnknown: false }); };
    await assert.rejects(service.writeScript({ ...libraryInput, generationIntentId: 'e57a06f7-700d-44ca-8a13-6707c58683b5' }), /不在文案库里/);
    scriptReply = null;
    // 极简页面：上传时本人确认一次，人物即显示已授权；重复确认不改原时间；非法编号直接拒绝
    const consented = service.confirmConsent(automaticAsset.id);
    assert.equal(consented.voiceConsented, true);
    const firstConsent = JSON.parse(fs.readFileSync(path.join(root, 'reference', 'assets', `${automaticAsset.id}.json`), 'utf8')).consentAt;
    service.confirmConsent(automaticAsset.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'reference', 'assets', `${automaticAsset.id}.json`), 'utf8')).consentAt, firstConsent);
    assert.throws(() => service.confirmConsent('../x'), { code: 'reference_asset_not_found' });
    const personPath = path.join(root, 'reference', 'assets', `${automaticAsset.id}.json`);
    const person = JSON.parse(fs.readFileSync(personPath));
    fs.writeFileSync(personPath, JSON.stringify({ ...person, seconds: 21.6 }));
    const shortDraft = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const shortQuote = await service.quote(shortDraft.id);
    assert.equal(shortQuote.quote.maximumSeconds, 5, 'the quote follows the script: 5 characters at 3.4 per second, plus 3 seconds');
    const longScript = '口播'.repeat(80);
    const longDraft = service.create({ referenceAssetId: automaticAsset.id, script: longScript });
    assert.equal((await service.quote(longDraft.id)).quote.maximumSeconds, 51, 'a 160-character script may run 51 seconds, longer than the 21.6-second recording');
    // A price page that times out (slow network to help.aliyun.com or apimart.ai) must not stop the video.
    const liveReference = options.readReferencePrices, liveCover = options.readCoverPrices;
    options.readCoverPrices = async () => { throw new Error('price_timeout'); };
    options.readReferencePrices = async () => ({ ...price, checkedAt: '2000-01-01T00:00:00Z' });
    const beforeStaleQuote = { ...counts };
    const clock = Date.now;
    try {
      Date.now = () => Date.parse(price.checkedOn) + 366 * 86400000;
      await assert.rejects(service.quote(shortDraft.id), { code: 'reference_price_unavailable' });
    } finally { Date.now = clock; }
    assert.equal(service.get(shortDraft.id).id, shortDraft.id);
    assert.deepEqual(counts, beforeStaleQuote);
    options.readReferencePrices = async () => { throw new Error('price_timeout'); };
    const offlineDraft = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const offlineQuote = await service.quote(offlineDraft.id);
    assert.ok(offlineQuote.quoteRevision, 'the quote falls back to the published prices');
    assert.equal(service.get(offlineDraft.id).quote.priceFallback, true, 'a bundled-price quote says so');
    assert.equal(service.get(offlineDraft.id).quote.priceCheckedOn, require('../shared/reference-human.json').price.checkedOn, 'and keeps the bundled price date');
    options.readReferencePrices = liveReference; options.readCoverPrices = liveCover;
    await service.prepare(shortDraft.id, shortQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(shortDraft.id).status, 'completed');
    assert.equal(videoExtensions.at(-1), true, 'a short recording is extended back and forth to the voice');
    measuredSeconds = 40;
    const extended = service.create({ referenceAssetId: automaticAsset.id, script: longScript });
    const extendedQuote = await service.quote(extended.id);
    await service.prepare(extended.id, extendedQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(extended.id).status, 'completed', 'a 40-second voice on a 21.6-second recording is fine now');
    measuredSeconds = 22;
    const tooLong = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const tooLongQuote = await service.quote(tooLong.id), videoBeforeLong = counts.video, asrBeforeLong = counts.asr;
    await service.prepare(tooLong.id, tooLongQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(tooLong.id).errorCode, 'reference_audio_too_long');
    assert.equal(service.get(tooLong.id).audioAvailable, true);
    assert.equal(counts.video, videoBeforeLong); assert.equal(counts.asr, asrBeforeLong);
    measuredSeconds = 3;
    const legacyDraft = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const legacyPath = path.join(root, 'reference', 'tasks', `${legacyDraft.id}.json`);
    fs.writeFileSync(legacyPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(legacyPath)), version: 4 }));
    assert.equal((await service.quote(legacyDraft.id)).quote.maximumSeconds, 45, 'legacy quote rules remain unchanged');
    // A version 5 draft has paid for nothing: it moves to the extended rules, since scripts are no longer capped to the recording.
    fs.writeFileSync(legacyPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(legacyPath)), version: 5 }));
    const movedQuote = await service.quote(legacyDraft.id);
    assert.deepEqual([movedQuote.pipelineVersion, movedQuote.quote.maximumSeconds], [6, 5], 'an unpaid version 5 draft is quoted by the script');
    // 400–500 字长文案按每秒 3.4 字估时长并封顶 119 秒，且尊重 includeCover: false，不强制叠加封面预留。
    const longest = service.create({ referenceAssetId: automaticAsset.id, script: '好'.repeat(420) });
    const longestQuoted = await service.quote(longest.id);
    assert.equal(longestQuoted.quote.maximumSeconds, 119, 'a 420-character script caps at 119 seconds');
    assert.equal(longestQuoted.quote.maximumCny, 13.12, 'a 420-character script with cover stays inside the 18-yuan cap');
    const longestNoCover = service.create({ referenceAssetId: automaticAsset.id, script: '好'.repeat(450), includeCover: false });
    const longestNoCoverQuoted = await service.quote(longestNoCover.id);
    assert.equal(longestNoCoverQuoted.includeCover, false, 'includeCover: false is respected');
    assert.equal(longestNoCoverQuoted.quote.coverReserveCny, 0, 'includeCover: false omits cover reserve');
    assert.equal(longestNoCoverQuoted.quote.maximumSeconds, 119);
    assert.equal(longestNoCoverQuoted.quote.maximumCny, 11.52, 'a 450-character script without cover costs 11.52 yuan');
    // 450 字长文案配出 105 秒语音（3.8 字/秒自然语速）顺利完成，不会触发 reference_audio_too_long。
    measuredSeconds = 105;
    const longNarration = service.create({ referenceAssetId: automaticAsset.id, script: '口播'.repeat(225), includeCover: false });
    const longNarrationQuote = await service.quote(longNarration.id);
    await service.prepare(longNarration.id, longNarrationQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(longNarration.id).status, 'completed', '450-char script with 105s measured audio completes');
    assert.equal(packageModes.at(-1), 'local_frame', 'includeCover: false packages with local_frame');
    // 超过 119 秒硬上限时仍拦截，并记录脱敏数值取证字段（不含 script 键名）。
    loggedEvents.length = 0;
    measuredSeconds = 119.5;
    const overMax = service.create({ referenceAssetId: automaticAsset.id, script: '口播'.repeat(225), includeCover: false });
    const overMaxQuote = await service.quote(overMax.id);
    await service.prepare(overMax.id, overMaxQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(overMax.id).errorCode, 'reference_audio_too_long');
    const failedEvent = loggedEvents.find((item) => item.action === 'task_failed' && item.payload?.task_id === overMax.id);
    assert.ok(failedEvent, 'task_failed telemetry event is logged');
    assert.equal(failedEvent.payload.char_count, 450);
    assert.equal(failedEvent.payload.measured_ms, 119500);
    assert.equal(failedEvent.payload.max_ms, 119000);
    assert.ok(failedEvent.payload.audio_bytes > 0);
    assert.equal(failedEvent.payload.sample_rate, 48000);
    assert.ok(Object.keys(failedEvent.payload).every((k) => !/script/iu.test(k)), 'telemetry keys must never contain script');
    measuredSeconds = 3;
    const sixty = service.create({ referenceAssetId: automaticAsset.id, script: '好'.repeat(276) });
    assert.equal((await service.quote(sixty.id)).quote.maximumSeconds, 85, 'a 276-character script is quoted at 85 seconds');
    // 数字念出来比写出来长（1280 念「一千二百八十」），报价要留够，否则配音花了钱才发现超长。
    const digits = service.create({ referenceAssetId: automaticAsset.id, script: '1'.repeat(40) });
    assert.equal((await service.quote(digits.id)).quote.maximumSeconds, 21, 'digits count one and a half: 60 units at 3.4 per second, plus 3');
    for (const seconds of [9.9, 10, 20, 40, 60]) {
      fs.writeFileSync(personPath, JSON.stringify({ ...person, seconds }));
      const item = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
      const q = await service.quote(item.id);
      assert.equal(q.quote.maximumSeconds, 5);
      if (seconds < 10) {
        const before = JSON.stringify(counts);
        await assert.rejects(service.prepare(item.id, q.quoteRevision, true, true), { code: 'reference_video_short' });
        assert.equal(JSON.stringify(counts), before, 'under 10 seconds stops before cloud calls');
      }
    }
    fs.writeFileSync(personPath, JSON.stringify(person));
    coverState = 'planned'; coverCalls = [];
    const joint = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const jointQuote = await service.quote(joint.id);
    assert.equal(jointQuote.quote.schemaVersion, 3); assert.equal(jointQuote.quote.maximumSeconds, 5);
    await service.prepare(joint.id, jointQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    // Covers are automatic: the content engine draws the AI cover while packaging
    // (cover_mode ai_design); the desktop asks no questions and buys nothing itself.
    assert.equal(service.get(joint.id).status, 'completed'); assert.equal(service.get(joint.id).autoCoverState, undefined);
    assert.equal(packageModes.at(-1), 'ai_design');
    assert.equal(coverCalls.length, 0);
    assert.ok(jointQuote.quote.coverReserveCny > 0, 'the quote the customer confirms includes the cover');
    transcriptMismatch = true;
    const incomplete = service.create({ referenceAssetId: automaticAsset.id, script: '测试口播。' });
    const incompleteQuote = await service.quote(incomplete.id), videosBeforeMismatch = counts.video;
    await service.prepare(incomplete.id, incompleteQuote.quoteRevision, true, true);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(incomplete.id).audioAvailable, true, 'failed narration remains available for listening');
    assert.equal(counts.video, videosBeforeMismatch, 'incomplete narration never purchases a video');
    // 识别对不上可以重新核对：复用已买的配音和识别，仍不一致就再停下，不多花一分钱
    assert.equal(service.get(incomplete.id).canResume, true);
    const paidBeforeRecheck = counts.voice + counts.asr;
    await service.resume(incomplete.id);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.get(incomplete.id).status, 'needs_attention', 'a genuine mismatch still stops');
    assert.equal(counts.voice + counts.asr + counts.video, paidBeforeRecheck + videosBeforeMismatch, 're-checking buys no voice, recognition or video');
    // 核对规则修好后（比如数字写法误判），同一条任务接着往下做，配音和识别仍然只买过一次
    transcriptMismatch = false;
    await service.resume(incomplete.id);
    while (service.isBusy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.notEqual(service.get(incomplete.id).status, 'needs_attention');
    assert.equal(counts.voice + counts.asr, paidBeforeRecheck, 'the fixed check reuses the paid narration');
    const gateway = createProviderGatewayClient({ config: { enabled: true, origin: 'https://example.com', blockPaidCalls: true }, requestImpl: () => { throw Error('network must not run'); } });
    await assert.rejects(gateway.fetch(gateway.url('/bailian/api/v1/services/aigc/image2video/video-synthesis'), { method: 'POST', body: '{}' }), { code: 'PAID_CALLS_DISABLED' });
    await gateway.close();
    let replayMode = 'lost', enrollmentPosts = 0;
    const recoveryProvider = createDigitalHumanProvider({ gatewayClient: {
      url: (route) => route,
      fetch: async (_route, input) => {
        if (input.method === 'POST' && JSON.parse(input.body).input?.action === 'query_voice') return { ok: true, json: async () => ({ output: { status: 'OK', target_model: 'cosyvoice-v3.5-flash' } }) };
        if (input.method === 'POST') {
          enrollmentPosts++;
          if (enrollmentPosts === 1) throw Error('reply lost');
          return { ok: true, json: async () => ({ output: { voice_id: 'cosyvoice-v3.5-flash-recovered' } }) };
        }
        return replayMode === 'lost'
          ? { ok: false, status: 404, json: async () => ({ error: 'receipt_not_found' }) }
          : { ok: false, status: 403, json: async () => ({ code: 'AccessDenied', request_id: 'original-rejected-request', message: 'model permission missing' }) };
      },
    } });
    const recoveryClient = createAutomaticVoiceClient({ provider: recoveryProvider, rootDir: path.join(root, 'recovery-voices'), uploadSample: options.uploadReferenceMedia });
    const enrollment = { assetId: automaticAsset.id, audioFile: sound, audioSha256: sha256(fs.readFileSync(sound)), operationId: 'first-confirmed-request' };
    await assert.rejects(recoveryClient.enroll(enrollment), { outcomeUnknown: true });
    await assert.rejects(recoveryClient.enroll(enrollment), { outcomeUnknown: true });
    assert.equal(enrollmentPosts, 1, 'missing receipt cannot permit a second purchase');
    replayMode = 'rejected';
    await assert.rejects(recoveryClient.enroll(enrollment), { originalRequestRejected: true, outcomeUnknown: false });
    await assert.rejects(recoveryClient.enroll(enrollment), { code: 'reference_voice_rejected' });
    const recoveredVoice = await recoveryClient.enroll({ ...enrollment, operationId: 'new-explicit-confirmation' });
    assert.equal(recoveredVoice.usable, true); assert.equal(enrollmentPosts, 2, 'only new explicit confirmation can replace a rejected enrollment');
    const speechEvents = ['first sentence', 'second sentence', 'last sentence'].map((part) => `data: ${JSON.stringify({ output: { audio: { data: Buffer.from(part).toString('base64') } } })}\n\n`).join('')
      + 'data: {"output":{"finish_reason":"stop"},"usage":{"characters":12}}\n\n';
    const streamProvider = createDigitalHumanProvider({ gatewayClient: { url: (route) => route, fetch: async () => ({ ok: true, headers: { 'content-type': 'text/event-stream' }, text: async () => speechEvents }) } });
    const fullSpeech = await streamProvider.request('/operations/original-stream');
    assert.equal(Buffer.from(fullSpeech.output.audio.data, 'base64').toString(), 'first sentencesecond sentencelast sentence', 'receipt recovery must retain every sentence');
    const fullFile = path.join(root, 'streamed.wav'); await recoveryClient.materialize(fullSpeech, fullFile);
    assert.equal(fs.readFileSync(fullFile, 'utf8'), 'first sentencesecond sentencelast sentence');
    assert.throws(() => parseSpeechStream(speechEvents.split('data: {"output":{"finish_reason"')[0]), { outcomeUnknown: true }, 'partial speech cannot be accepted as complete');
    // 105 秒 48kHz 单声道 WAV（约 10.08MB）通过 16MB 语音流与落盘校验；超过 16MB 抛 retrySafe 而不永久锁死任务。
    const wav105s = Buffer.alloc(105 * 48000 * 2, 0x11);
    const largeStreamEvents = `data: ${JSON.stringify({ request_id: 'req-105s', output: { audio: { data: wav105s.toString('base64') } } })}\n\ndata: {"output":{"finish_reason":"stop"},"usage":{"characters":420}}\n\n`;
    const parsed105s = parseSpeechStream(largeStreamEvents);
    assert.equal(Buffer.from(parsed105s.output.audio.data, 'base64').length, wav105s.length);
    const largeFile = path.join(root, 'streamed-105s.wav');
    await recoveryClient.materialize(parsed105s, largeFile);
    assert.equal(fs.statSync(largeFile).size, wav105s.length);
    const wavOver16m = Buffer.alloc(16 * 1024 * 1024 + 1024, 0x22);
    const overStreamEvents = `data: ${JSON.stringify({ output: { audio: { data: wavOver16m.toString('base64') } } })}\n\ndata: {"output":{"finish_reason":"stop"}}\n\n`;
    assert.throws(() => parseSpeechStream(overStreamEvents), (err) => err.code === 'reference_speech_stream_large' && err.retrySafe === true && err.audioBytes === wavOver16m.length);
    // EXPECTED_STOP 收缩：响应/边界/分段内部故障必须按 error 上报生成问题包，用户参数校验错误仍为 warn。
    for (const fault of ['digital_human_response_invalid', 'digital_human_audio_boundary_missing', 'digital_human_script_segment_invalid']) {
      assert.equal(isExpectedStop(fault), false, `${fault} must log at error level`);
    }
    assert.equal(isExpectedStop('reference_script_invalid'), true);
    assert.equal(isExpectedStop('viral_person_missing'), true);
    // 自写稿上次失败后，重新提交同一篇稿子允许创建新任务，不静默锁回旧失败任务。
    const viralRoot = path.join(root, 'viral-resubmit');
    const viralPipeline = createViralPipeline({
      root: viralRoot,
      reference: { assets: () => ({ items: [{ id: automaticAsset.id, available: true, voiceSampleReady: true, voiceConsented: true }] }) },
      scout: {}, provider: {}, renderCover: async () => {}, probe: async () => ({ width: 720, height: 1280 }), resolveVideo: async () => null,
    });
    const ownEntry = { own: true, title: '自写稿测试', script: '这是一段用来测试自写稿失败后重新提交的口播文案。' };
    const firstOwn = viralPipeline.startFromScript({ libraryItem: ownEntry, assetId: automaticAsset.id });
    const firstJobPath = path.join(viralRoot, 'viral-jobs', `${firstOwn.id}.json`);
    const firstJobRecord = JSON.parse(fs.readFileSync(firstJobPath, 'utf8'));
    firstJobRecord.status = 'failed'; firstJobRecord.final = false; firstJobRecord.taskId = overMax.id;
    fs.writeFileSync(firstJobPath, JSON.stringify(firstJobRecord));
    const resubmittedOwn = viralPipeline.startFromScript({ libraryItem: ownEntry, assetId: automaticAsset.id });
    assert.notEqual(resubmittedOwn.id, firstOwn.id, 'resubmitting a failed own script starts a fresh job');
    assert.equal(resubmittedOwn.status, 'queued');
    await viralPipeline.close();
    assert.equal(fs.readFileSync(source, 'utf8'), 'reference-fixture');
    console.log('reference-human self-check passed: automatic voice consent/budget, enrollment interruption/restart/reuse, script receipt, legacy tasks, captions/music/cover');
  } finally {
    await service?.close(); fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
