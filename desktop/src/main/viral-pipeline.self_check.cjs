const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createViralPipeline, coverWords, textFromUtterances } = require('./viral-pipeline.cjs');

assert.deepEqual(coverWords('买还是租？算完这笔账，八成物业选错', ['八成物业选错', '洗地机租赁', '物业降本', '这个短语太长了不能上封面']),
  { title: '买还是租', subtitle: '算完这笔账', tags: ['八成物业选错', '洗地机租赁', '物业降本'] });
assert.equal(coverWords('一二三四五六七八九十甲乙丙丁').title, '一二三四五六七八九十甲乙', '没有标点时截到 12 字');
assert.equal(textFromUtterances({ result: { utterances: [{ text: '物业经理' }, { text: '别再招保洁了' }] } }), '物业经理别再招保洁了');
assert.equal(textFromUtterances({ result: { text: ' 整段文字 ' } }), '整段文字');

const ORIGINAL = '物业经理千万别再招保洁了，一台洗地机顶六个人，一年省下二十万人工，评论区都在问多少钱，今天我就把账算给你看。';
const item = (id, patch = {}) => ({ id, platform: 'douyin', url: `https://www.douyin.com/video/${id}`, title: '物业经理别再招保洁了', body: '#物业 #洗地机', author: { name: '保洁老周' },
  metrics: { likes: 83900 }, media: { url: 'https://v3-web.douyinvod.com/a.mp4', durationSeconds: 40 }, ...patch });

function world({ quoteCny = 4, original = true, attentionOnce = false, asrRejectOnce = false, consented = true, queryRejected = false } = {}) {
  const calls = { download: 0, ffmpeg: 0, asr: [], asrQuery: 0, write: [], create: 0, quote: 0, prepare: 0, resume: 0, refresh: 0, cover: 0, notify: [] };
  const tasks = new Map();
  let attention = attentionOnce, asrReject = asrRejectOnce;
  const advance = (task) => {
    // 每次查询推进一格：配音 → 数字人 → 剪辑 → 完成；可以模拟一次中途失败
    const order = ['audio_preparing', 'video_submitting', 'video_generating', 'packaging', 'completed'];
    if (attention && task.status === 'video_generating') { attention = false; task.status = 'needs_attention'; task.canResume = true; task.error = '数字人生成失败'; return; }
    const next = order[order.indexOf(task.status) + 1];
    if (next) { task.status = next; task.progress = { video_submitting: 30, video_generating: 50, packaging: 80, completed: 100 }[next]; }
    if (task.status === 'completed') task.generatedVideoId = `generated_video_${task.id}`;
  };
  const reference = {
    assets: () => ({ items: [{ id: 'rha_1', available: true, voiceSampleReady: true, voiceConsented: consented }] }),
    writeScript: async (input) => { calls.write.push(input); return { title: '买还是租？算完这笔账', script: '你还在为夜班保洁排不开人发愁吗？先看地面材质，再算清洁面积。', emphasisPhrases: ['洗地机租赁'],
      originality: original ? { overlapRatio: 0.04, passed: true, attempts: 1, extra: 'fixture-private' } : { overlapRatio: 0.4, passed: false, attempts: 2 }, structure: [{ part: '钩子', method: '反问' }] }; },
    create: (input) => { calls.create++; const task = { id: `rh_task_${calls.create}`, status: 'draft', input }; tasks.set(task.id, task); return { ...task }; },
    get: async (id) => { const task = tasks.get(id); if (!['draft', 'needs_attention', 'outcome_unknown'].includes(task.status)) advance(task); return { ...task }; },
    quote: async (id) => { calls.quote++; const task = tasks.get(id); task.quote = { maximumCny: quoteCny }; task.quoteRevision = 'rev-1'; return { ...task }; },
    prepare: async (id, revision, consent, generateVideo) => { calls.prepare++; assert.equal(revision, 'rev-1'); assert.equal(consent, false, '不代为确认声音授权'); assert.equal(generateVideo, true);
      const task = tasks.get(id); task.status = 'audio_preparing'; task.progress = 10; return { ...task }; },
    resume: async (id) => { calls.resume++; tasks.get(id).status = 'video_generating'; },
    refresh: async () => { calls.refresh++; },
    coverSource: async (id) => { const file = path.join(os.tmpdir(), `${id}-base.mp4`); fs.writeFileSync(file, 'mp4'); return { path: file, face: { x: 0.3, y: 0.4, right: 0.7, bottom: 0.6 } }; }
  };
  const provider = { request: async (route, init = {}) => {
    if (route.startsWith('/operations/')) { calls.asrQuery++; if (queryRejected) { queryRejected = false; throw Object.assign(new Error('rejected receipt'), { originalRequestRejected: true }); } return { result: { text: ORIGINAL } }; }
    calls.asr.push(init.operationId);
    if (asrReject) { asrReject = false; throw Object.assign(new Error('rejected'), { outcomeUnknown: false }); }
    assert.ok(init.body.audio.data.length > 0);
    return { result: { utterances: [{ text: ORIGINAL }] } };
  } };
  const deps = {
    scout: { downloadMedia: async (_item, target) => { calls.download++; fs.writeFileSync(target, 'video'); } },
    provider, reference, pollMs: 1, ffmpegPath: 'ffmpeg-test',
    run: async (_bin, args) => { calls.ffmpeg++; fs.writeFileSync(args.at(-1), 'wav'); },
    resolveVideo: async (id) => { const file = path.join(os.tmpdir(), `${id}.mp4`); fs.writeFileSync(file, 'mp4'); return { generated_video_id: id, absolute_path: file }; },
    probe: async () => ({ width: 1080, height: 1920 }),
    renderCover: async (input) => { calls.cover++; assert.match(input.source, /-base.mp4$/, '封面用没加字幕的原片'); assert.deepEqual(input.face, { x: 0.3, y: 0.4, right: 0.7, bottom: 0.6 }); assert.equal(input.title, '买还是租'); assert.equal(input.subtitle, '算完这笔账'); fs.writeFileSync(input.target, 'jpg'); },
    fontFile: 'font.ttf', notify: (title) => calls.notify.push(title)
  };
  return { calls, tasks, deps, reference };
}
const until = async (pipeline, id, status) => {
  for (let i = 0; i < 400; i++) { const job = pipeline.list().items.find((j) => j.id === id); if (status.includes(job.status)) return job; await new Promise((r) => setTimeout(r, 2)); }
  throw new Error(`job did not reach ${status}`);
};
const newRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'viral-pipeline-'));
const start = (pipeline, extra = {}) => pipeline.start({ item: item('7400000000000000001'), assetId: 'rha_1', industry: '清洁设备渠道商', business: '本公司洗地机支持租赁', ...extra });

(async () => {
  // 1. 正常一键到底：每个付费环节只提交一次，封面本地合成，完成后通知
  {
    const w = world(), root = newRoot();
    const updates = [];
    const pipeline = createViralPipeline({ root, ...w.deps, onChange: value => updates.push(value) });
    const job = start(pipeline);
    const done = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(done.status, 'done', done.error);
    assert.deepEqual(done.steps.map((s) => s.state), ['done', 'done', 'done', 'done', 'done', 'done']);
    assert.equal(done.transcriptSource, 'asr');
    assert.ok(updates.some(update => update.items.some(item => item.script?.originality?.passed)));
    assert.doesNotMatch(JSON.stringify(updates), /fixture-private/);
    assert.equal(done.coverReady, true);
    assert.deepEqual([w.calls.download, w.calls.ffmpeg, w.calls.asr.length, w.calls.write.length, w.calls.create, w.calls.quote, w.calls.prepare, w.calls.cover], [1, 1, 1, 1, 1, 1, 1, 1]);
    assert.equal(w.calls.write[0].referenceSource.body, ORIGINAL, '仿写用的是原口播转写，不是视频描述');
    assert.equal(w.calls.write[0].business, '本公司洗地机支持租赁');
    assert.equal(w.tasks.get(done.taskId).input.includeCover, false, '不走付费 AI 封面');
    assert.deepEqual(w.calls.notify, ['一键成片完成']);
    assert.equal(start(pipeline).id === job.id, false, '做完的爆款可以再做一条');
    await pipeline.close();
  }
  // 2. 报价超过每条上限：不配音、不生成数字人
  {
    const reports = [];
    const w = world({ quoteCny: 18.5 }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps, report: (details) => reports.push(details) });
    const failed = await until(pipeline, start(pipeline).id, ['done', 'failed']);
    // 停下要上报（用户 2026-12-03）：原因代码、停在哪一步、报价和上限
    assert.equal(reports.length, 1);
    assert.deepEqual([reports[0].code, reports[0].max_cny, reports[0].quote_cny, reports[0].final], ['viral_budget', 18, 18.5, true]);
    assert.equal(reports[0].job_id, failed.id);
    assert.match(failed.error, /超过每条 18 元的上限/, '默认上限 18 元（用户 2026-12-03）');
    assert.equal(failed.retryable, false);
    assert.equal(w.calls.prepare, 0);
    // 从爆款链接出片：停下前已经花了识别费和写稿额度，再点一次不能重新花一遍。
    assert.equal(failed.holdsItem, true, "链接出片超预算后仍占着这条爆款");
    assert.equal(start(pipeline).id, failed.id, "再点一次拿回原任务，不重新识别和写稿");
    assert.deepEqual([w.calls.asr.length, w.calls.write.length], [1, 1], "识别和写稿都只花了一次");
    await pipeline.close();
  }
  // 3. 仿写不达标：停在仿写，不建口播任务
  {
    const w = world({ original: false }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const failed = await until(pipeline, start(pipeline).id, ['done', 'failed']);
    assert.match(failed.error, /不适合仿写.*40%/);
    assert.equal(w.calls.create, 0);
    await pipeline.close();
  }
  // 4. 关软件再打开：从断点继续，已提交的识别、写稿、配音和数字人都不再提交
  {
    const w = world(), root = newRoot();
    let first = createViralPipeline({ root, ...w.deps, pollMs: 50 });
    const job = start(first);
    for (let i = 0; i < 400 && !(first.list().items[0].step === 'video'); i++) await new Promise((r) => setTimeout(r, 2));
    await first.close();
    assert.equal(first.list().items[0].status, 'queued', '关闭时进行中的任务回到排队，不算失败');
    const second = createViralPipeline({ root, ...w.deps });
    second.resume();
    const done = await until(second, job.id, ['done', 'failed']);
    assert.equal(done.status, 'done', done.error);
    assert.deepEqual([w.calls.asr.length, w.calls.write.length, w.calls.create, w.calls.prepare], [1, 1, 1, 1]);
    await second.close();
  }
  // 5. 数字人中途失败：可以重试，重试按原任务恢复，不重新配音或新建任务
  {
    const w = world({ attentionOnce: true }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const job = start(pipeline);
    const failed = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(failed.status, 'failed'); assert.equal(failed.retryable, true); assert.match(failed.error, /数字人生成失败/);
    assert.equal(failed.steps.find((s) => s.state === 'failed').id, 'video');
    await pipeline.retry(job.id);
    const done = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(done.status, 'done', done.error);
    assert.deepEqual([w.calls.resume, w.calls.prepare, w.calls.create], [1, 1, 1]);
    await pipeline.close();
  }
  // 6. 识别请求被明确拒绝（没扣费）：重试时换新的操作号
  {
    const w = world({ asrRejectOnce: true }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const job = start(pipeline);
    assert.equal((await until(pipeline, job.id, ['done', 'failed'])).status, 'failed');
    await pipeline.retry(job.id);
    assert.equal((await until(pipeline, job.id, ['done', 'failed'])).status, 'done');
    assert.equal(w.calls.asr.length, 2); assert.notEqual(w.calls.asr[0], w.calls.asr[1]);
    assert.equal(w.calls.download, 1, '已下载的视频不重复下载');
    await pipeline.close();
  }
  // 7. 小红书图文：直接用笔记正文，不下载、不识别
  {
    const w = world(), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const job = start(pipeline, { item: item('6720000000000000000000ab', { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/6720000000000000000000ab', media: null, body: ORIGINAL }) });
    const done = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(done.transcriptSource, 'note');
    assert.deepEqual([w.calls.download, w.calls.asr.length], [0, 0]);
    // 删除只删记录，进行中的不能删
    assert.deepEqual(pipeline.remove(job.id), { removed: true });
    assert.equal(pipeline.list().items.length, 0);
    await pipeline.close();
  }
  // 8. 失败后再点同一条：不新建第二条（不会再扣写稿额度或重新配音）；已开始付费的不能移出队列
  {
    const w = world({ attentionOnce: true }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const job = start(pipeline);
    assert.equal((await until(pipeline, job.id, ['done', 'failed'])).status, 'failed');
    assert.equal(start(pipeline).id, job.id, '同一条爆款返回原任务');
    assert.equal(pipeline.list().items.length, 1);
    assert.equal(pipeline.list().items[0].holdsItem, true);
    assert.throws(() => pipeline.remove(job.id), { code: 'viral_job_paid' });
    assert.deepEqual([w.calls.write.length, w.calls.create], [1, 1]);
    await pipeline.close();
  }
  // 9. 识别已提交后软件退出：重启只查回执，不重新提交；回执证明原请求被拒绝时换新操作号
  for (const rejected of [false, true]) {
    const w = world({ queryRejected: rejected }), root = newRoot();
    const first = createViralPipeline({ root, ...w.deps });
    const job = start(first);
    await first.close();
    const file = path.join(root, 'viral-jobs', `${job.id}.json`);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 模拟：识别请求已发出、结果没来得及写盘就退出
    Object.assign(saved, { status: 'running', step: 'extract', transcript: undefined, script: undefined, taskId: undefined, generatedVideoId: undefined, asr: { id: 'op-before-crash', submitted: true } });
    fs.writeFileSync(file, JSON.stringify(saved));
    const asrBefore = w.calls.asr.length;
    const second = createViralPipeline({ root, ...w.deps });
    second.resume();
    let state = await until(second, job.id, ['done', 'failed']);
    if (rejected) {
      assert.equal(state.status, 'failed');
      assert.equal(w.calls.asr.length, asrBefore, '查到被拒绝时这一轮不自动重发');
      await second.retry(job.id);
      state = await until(second, job.id, ['done', 'failed']);
      assert.equal(w.calls.asr.length, asrBefore + 1); assert.notEqual(w.calls.asr.at(-1), 'op-before-crash');
    } else assert.equal(w.calls.asr.length, asrBefore, '只查回执，不重新提交识别');
    assert.equal(state.status, 'done', state.error);
    assert.ok(w.calls.asrQuery >= 1);
    await second.close();
  }
  // 10. 关闭后不再开始任何付费步骤
  {
    const w = world(), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const realDownload = w.deps.scout.downloadMedia;
    let closing;
    w.deps.scout.downloadMedia = async (...args) => { closing = pipeline.close(); return realDownload(...args); };
    const job = start(pipeline);
    await closing; await new Promise((r) => setTimeout(r, 20));
    assert.equal(pipeline.list().items.find((j) => j.id === job.id).status, 'queued');
    assert.deepEqual([w.calls.asr.length, w.calls.write.length, w.calls.create, w.calls.prepare], [0, 0, 0, 0]);
  }
  // 11. 人物没确认声音授权：开始前就拦下，不花识别费和写稿额度
  {
    const w = world({ consented: false }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    assert.throws(() => start(pipeline), { code: 'viral_voice_consent' });
    assert.deepEqual([w.calls.download, w.calls.asr.length, w.calls.write.length], [0, 0, 0]);
    await pipeline.close();
  }
  // 12. 客户从文案库选原创稿：不识别、不写稿，直接配音和数字人；同一条不重复出片
  {
    const w = world(), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const libraryItem = { id: '7400000000000000001', platform: 'douyin', title: '买还是租？算完这笔账', script: '你还在为夜班保洁排不开人发愁吗？先看地面材质。', emphasisPhrases: ['地面材质', '不存在'],
      source: { title: '原爆款标题', author: '保洁老周', url: 'https://www.douyin.com/video/7400000000000000001', likes: 83900 } };
    const job = pipeline.startFromScript({ libraryItem, assetId: 'rha_1', industry: '清洁设备渠道商', business: '', maxCny: 6 });
    assert.equal(job.mode, 'script');
    const done = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(done.status, 'done', done.error);
    assert.deepEqual([w.calls.download, w.calls.asr.length, w.calls.write.length, w.calls.create, w.calls.prepare], [0, 0, 0, 1, 1]);
    const task = w.tasks.get(done.taskId);
    assert.equal(task.input.script, libraryItem.script, '照着客户选的原创稿出片');
    assert.deepEqual(task.input.emphasisPhrases, ['地面材质']);
    assert.equal(pipeline.startFromScript({ libraryItem, assetId: 'rha_1', maxCny: 6 }).id === job.id, false, '做完可以再做一条');
    assert.throws(() => pipeline.startFromScript({ libraryItem: { ...libraryItem, script: 'x'.repeat(501) }, assetId: 'rha_1' }), { code: 'viral_item_invalid' });
    assert.throws(() => pipeline.startFromScript({ libraryItem: { ...libraryItem, id: '../x' }, assetId: 'rha_1' }), { code: 'viral_item_invalid' });
    await pipeline.close();
  }
  // 13. 文案库出片失败后：同一个人同一篇稿子再点是重试原任务；换了视频或换了稿子才是新的一条（2026-11-02 实测：重录也拿回旧任务）
  {
    const w = world({ attentionOnce: true }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    w.deps.reference.assets = () => ({ items: ['rha_1', 'rha_2'].map((id) => ({ id, available: true, voiceSampleReady: true, voiceConsented: true })) });
    const libraryItem = { id: '7400000000000000002', platform: 'douyin', title: '买还是租', script: '第一版稿子，先看地面材质。', emphasisPhrases: [], source: {} };
    const failed = await until(pipeline, pipeline.startFromScript({ libraryItem, assetId: 'rha_1', maxCny: 6 }).id, ['done', 'failed']);
    assert.equal(failed.status, 'failed');
    assert.equal(pipeline.startFromScript({ libraryItem, assetId: 'rha_1', maxCny: 6 }).id, failed.id, '同一个人同一篇：拿回原任务，不重复付费');
    const newPerson = pipeline.startFromScript({ libraryItem, assetId: 'rha_2', maxCny: 6 });
    assert.notEqual(newPerson.id, failed.id, '重录了视频：是新的一条');
    assert.equal(pipeline.startFromScript({ libraryItem, assetId: 'rha_2', maxCny: 6 }).id, newPerson.id, '正在做时不并行开第二条');
    assert.equal((await until(pipeline, newPerson.id, ['done', 'failed'])).status, 'done');
    const newScript = pipeline.startFromScript({ libraryItem: { ...libraryItem, script: '第二版稿子，先算一笔账。' }, assetId: 'rha_1', maxCny: 6 });
    assert.notEqual(newScript.id, failed.id, '换了稿子：是新的一条');
    await until(pipeline, newScript.id, ['done', 'failed']);
    await pipeline.close();
  }
  // 13b. 客户自己写的稿（2026-11-04）：不要文案库编号和平台，不编爆款来源；同一篇正在做不开第二条；超长或空着拦下
  {
    const w = world(), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const own = { own: true, title: '夜班保洁怎么排', script: '夜班保洁排不开人？一台洗地机顶两个人，先看地面材质。', emphasisPhrases: ['地面材质', '没有的词'] };
    const job = pipeline.startFromScript({ libraryItem: own, assetId: 'rha_1', maxCny: 6 });
    assert.equal(job.mode, 'script');
    assert.equal(job.platform, 'manual');
    assert.equal(pipeline.startFromScript({ libraryItem: own, assetId: 'rha_1', maxCny: 6 }).id, job.id, '同一篇正在做：不并行开第二条');
    const done = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(done.status, 'done', done.error);
    assert.deepEqual([w.calls.download, w.calls.asr.length, w.calls.write.length, w.calls.create, w.calls.prepare], [0, 0, 0, 1, 1]);
    const task = w.tasks.get(done.taskId);
    assert.equal(task.input.script, own.script, '照着客户自己写的稿出片');
    assert.equal(task.input.referenceSource, undefined, '自己写的稿不编爆款来源');
    assert.deepEqual(task.input.emphasisPhrases, ['地面材质']);
    const other = pipeline.startFromScript({ libraryItem: { ...own, script: '另一篇自己写的稿。' }, assetId: 'rha_1', maxCny: 6 });
    assert.notEqual(other.id, job.id, '换一篇是新的一条');
    await until(pipeline, other.id, ['done', 'failed']);
    for (const bad of [{ ...own, title: '标'.repeat(25) }, { ...own, script: 'x'.repeat(501) }, { ...own, script: '  ' }, { ...own, title: '' }, { ...own, own: 'yes' }])
      assert.throws(() => pipeline.startFromScript({ libraryItem: bad, assetId: 'rha_1' }), { code: 'viral_item_invalid' });
    // 13c. 从微信复制的稿（2026-11-06 实测）：表情和 [月亮] 会被配音念成「明明」「满陇」，核对失败白花配音费。
    // 念之前去掉表情和表情码，破折号变停顿，「+」写成「加」，三个以上的日期列表用顿号；字一个不少。
    const pasted = '如果你希望有一款获客软件——🤖\n又能让你跑了一天业务，[月亮]晚上不用再熬夜剪视频，客户咨询不会没人回💬？\n✅那就一定是——玺联惠AI获客软件！四个AI员工👷，全包了‼\n11月20/21/22，清洁机器人+AI短视频获客展训营，价格 3/5 折💪💪💪';
    const cleaned = pipeline.startFromScript({ libraryItem: { own: true, title: '玺联惠🤖AI获客[呲牙]', script: pasted }, assetId: 'rha_1', maxCny: 6 });
    const cleanedDone = await until(pipeline, cleaned.id, ['done', 'failed']);
    const spoken = w.tasks.get(cleanedDone.taskId).input;
    assert.equal(spoken.script, '如果你希望有一款获客软件，又能让你跑了一天业务，晚上不用再熬夜剪视频，客户咨询不会没人回？那就一定是，玺联惠AI获客软件！四个AI员工，全包了，11月20、21、22，清洁机器人加AI短视频获客展训营，价格 3/5 折');
    assert.equal(spoken.title, '玺联惠AI获客');
    assert.ok(!/[\p{Extended_Pictographic}\[\]—]/u.test(spoken.script + spoken.title), '不把表情、表情码、破折号交给配音');
    assert.throws(() => pipeline.startFromScript({ libraryItem: { own: true, title: '标题', script: '💪💪[月亮]' }, assetId: 'rha_1' }), { code: 'viral_item_invalid' }, '只有表情：拦下，不花钱');
    // 审查（2026-11-06）：真字、日期、区间、产品名不能被改掉或删掉。
    const { cleanSpokenScript } = require('./spoken-script.cjs');
    for (const [input, expected] of [['[重要]三点，[AI]时代', '[重要]三点，[AI]时代'], ['2026/11/06开课', '2026/11/06开课'], ['10–20元，9:00—18:00', '10到20元，9:00到18:00'],
      ['C++开发，1+1=2', 'C++开发，1+1=2'], ['清洁机器人+AI，AI+清洁', '清洁机器人加AI，AI加清洁'], ['[月亮]晚上[呲牙]好', '晚上好']])
      assert.equal(cleanSpokenScript(input), expected, input);
    await pipeline.close();
  }
  // 14. 文案库出片超预算：什么都没买，可以删掉，也可以再出一条（2026-11-02 实测卡住）
  {
    const w = world({ quoteCny: 18.5 }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const libraryItem = { id: '7400000000000000003', platform: 'douyin', title: '买还是租', script: '一篇很长的稿子。', emphasisPhrases: [], source: {} };
    const stopped = await until(pipeline, pipeline.startFromScript({ libraryItem, assetId: 'rha_1' }).id, ['done', 'failed']);
    assert.equal(stopped.holdsItem, false);
    assert.equal(w.calls.prepare, 0);
    assert.deepEqual(pipeline.remove(stopped.id), { removed: true });
    await pipeline.close();
  }
  {
    const w = world({ consented: false }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    assert.throws(() => pipeline.startFromScript({ libraryItem: { id: '1', platform: 'douyin', title: 't', script: 's' }, assetId: 'rha_1' }), { code: 'viral_voice_consent' });
    await pipeline.close();
  }
  // 13. 内部做文案库：只提取原口播就停，不写稿（客户点「仿写」时才写）、不建口播任务；不需要出镜人物
  {
    const w = world({ consented: false }), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    const job = pipeline.start({ item: item('7400000000000000001'), assetId: undefined, industry: '清洁设备渠道商', business: '', mode: 'library' });
    const done = await until(pipeline, job.id, ['done', 'failed']);
    assert.equal(done.status, 'done', done.error);
    assert.deepEqual([w.calls.asr.length, w.calls.write.length, w.calls.create, w.calls.prepare], [1, 0, 0, 0]);
    assert.deepEqual(pipeline.libraryTranscripts(), [{ sourceId: '7400000000000000001', transcript: ORIGINAL }]);
    const again = pipeline.start({ item: item('7400000000000000001'), assetId: undefined, industry: '清洁设备渠道商', business: '', mode: 'library' });
    assert.equal(again.id, job.id, '已提取好的再点一次不重新花钱');
    assert.equal(w.calls.asr.length, 1);
    // 已知时长太短的视频下载前就跳过，不花下载和识别的钱
    const short = pipeline.start({ item: item('7400000000000000002', { media: { url: 'https://v3-web.douyinvod.com/s.mp4', durationSeconds: 9 } }), industry: '清洁设备渠道商', business: '', mode: 'library' });
    assert.match((await until(pipeline, short.id, ['done', 'failed'])).error, /只有 9 秒/);
    assert.deepEqual([w.calls.download, w.calls.asr.length], [1, 1]);
    await pipeline.close();
  }
  // 14. 文案库再点一次：下载失败的拿回旧任务（由调用方重试，不另建一条）；确定用不了的不再排队
  {
    const w = world();
    let downloadFails = true;
    const scout = { downloadMedia: async (_item, target) => { if (downloadFails) { downloadFails = false; throw Object.assign(new Error('抖音视频下载失败，请稍后重试。'), { code: 'VIRAL_MEDIA_DOWNLOAD' }); } fs.writeFileSync(target, 'video'); } };
    const silent = { request: async () => { w.calls.asr.push('silent'); return { result: { text: '' } }; } };
    const pipeline = createViralPipeline({ root: newRoot(), ...w.deps, scout, provider: silent });
    const lib = (patch) => pipeline.start({ item: item('7400000000000000001', patch), assetId: 'rha_1', industry: '清洁设备渠道商', business: '', mode: 'library' });
    const job = lib({ body: '#洗地机' });
    assert.equal((await until(pipeline, job.id, ['failed'])).holdsItem, true);
    const again = lib({ body: '#洗地机' });
    assert.deepEqual([again.id, again.status, again.holdsItem], [job.id, 'failed', true], '下载失败的拿回原任务，可以重试');
    await pipeline.retry(job.id);
    const mute = await until(pipeline, job.id, ['done', 'failed']);
    assert.match(mute.error, /读不到原口播/);
    assert.equal(lib({ body: '#洗地机' }).id, job.id, '没有口播的再点一次不新建任务、不再花识别费');
    assert.equal(w.calls.asr.length, 1);
    await pipeline.close();
  }
  // 输入校验
  {
    const w = world(), pipeline = createViralPipeline({ root: newRoot(), ...w.deps });
    assert.throws(() => pipeline.start({ item: { id: '1', platform: 'weibo', url: 'x' }, assetId: 'a' }), { code: 'viral_item_invalid' });
    assert.throws(() => pipeline.start({ item: item('1'), assetId: '' }), { code: 'viral_person_missing' });
    assert.throws(() => pipeline.start({ item: item('1', { url: 'https://evil.example.com/video/1' }), assetId: 'rha_1' }), { code: 'viral_item_invalid' });
    assert.throws(() => pipeline.start({ item: item('../../x'), assetId: 'rha_1' }), { code: 'viral_item_invalid' });
    await assert.rejects(pipeline.retry('vp_not-a-job'), { code: 'viral_job_not_found' });
    await pipeline.close();
  }
  console.log('viral pipeline self-check passed: no second job for a paid item, ASR receipt-only recovery and rejected-receipt reset, no paid step after close, consent checked before spending, one-click end to end, budget gate before paid work, unoriginal stop, restart resumes without resubmitting, resume failed task, rejected ASR gets a new operation, note text path, cover words');
})().catch((error) => { console.error(error); process.exit(1); });
