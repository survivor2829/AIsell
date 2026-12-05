// 场景效果视频 · 无人实拍 (pipeline 6) without any paid call: the pick lists, the plan and its prompts,
// prices, the time estimate, and the whole flow 场景图 → 镜头同时拍 → 拼接 → 一行字幕.
"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const catalog = require('./scene-video-catalog.cjs');
const real = require('./real-shoot-director.cjs');
const ai = require('./real-shoot-ai-director.cjs');
const { estimateTask, recordTiming, readTimings, slotFinish, DEFAULTS } = require('./product-video-eta.cjs');
const { createProductVideoService } = require('./product-video-service.cjs');
const { parseDirectPrices, storyImagePrice, validPrices, quotePlan } = require('./product-video-pricing.cjs');
const { taskIdOf } = require('./digital-human-provider.cjs');
const { SCENES } = require('./video-directors.cjs');

const width = (text) => [...text].reduce((sum, char) => sum + (char.codePointAt(0) <= 0x7f ? 0.5 : 1), 0);
const base = { mode: 'product', durationSeconds: 30, deviceId: 'robot_scrubber', sceneIds: ['factory'], floorId: 'epoxy', dirtIds: ['oil'], productName: 'CC1 Pro' };

// Every choice the page offers is consistent, and every subtitle fits one line.
{
  for (const point of catalog.POINTS) assert.ok(width(point.caption) <= catalog.CAPTION_WIDTH, `${point.id} caption fits one line`);
  for (const device of catalog.DEVICES) {
    assert.ok(catalog.GROUPS.some((group) => group.id === device.group));
    assert.ok(device.scenes.every((id) => SCENES.some((scene) => scene.id === id) && catalog.SCENE_DETAIL[id]), `${device.id} scenes`);
    assert.ok(device.floors.every((id) => catalog.FLOORS.some((row) => row.id === id)), `${device.id} floors`);
    assert.ok(device.dirt.every((id) => catalog.DIRT.some((row) => row.id === id)), `${device.id} dirt`);
    assert.ok(catalog.forDevice(device).some((point) => !point.core), `${device.id} has selling points`);
  }
  const choices = catalog.choices();
  assert.equal(choices.pointLimit[15], 3); assert.equal(choices.pointLimit[60], 8);
  assert.ok(!choices.points.some((point) => point.id === 'clean'), 'the core cleaning shot is not a pick');
  // Robots never show people; a walk-behind machine shows only the operator's hands and legs.
  const robot = catalog.DEVICES.find((row) => row.id === 'robot_scrubber');
  assert.equal(robot.operator, 'none');
  assert.ok(catalog.forDevice(robot).some((point) => point.id === 'water') && catalog.forDevice(robot).some((point) => point.id === 'lift'));
  assert.ok(!catalog.forDevice(catalog.DEVICES.find((row) => row.id === 'walk_scrubber')).some((point) => point.id === 'lift'), 'a push machine does not ride lifts');
  assert.deepEqual(catalog.sceneDefaults('factory', robot), { floorId: 'epoxy', dirtIds: ['oil'] });
}
// Every device, scene and selling point gives a prompt the model accepts.
{
  for (const device of catalog.DEVICES) for (const sceneId of device.scenes) {
    const defaults = catalog.sceneDefaults(sceneId, device);
    const points = catalog.forDevice(device).filter((point) => !point.core).map((point) => point.id);
    for (let i = 0; i < points.length; i += 8) {
      const plan = real.planRealShoot({ ...base, durationSeconds: 60, deviceId: device.id, sceneIds: [sceneId], ...defaults, pointIds: points.slice(i, i + 8), extraImageIds: ['a', 'b'] });
      for (const shot of plan.shots) {
        assert.ok([...shot.prompt].length <= real.PROMPT_LIMIT, `${device.id}/${sceneId}/${shot.pointId} prompt length`);
        assert.ok(shot.seconds >= 2 && shot.seconds <= 15);
        assert.match(shot.prompt, /一镜到底/u);
        // A customer's video (2026-11-19): a driver on an unmanned robot, extra machines, a person merging into the machine.
        if (device.operator === 'none') { assert.match(shot.prompt, /没有任何人/u); assert.match(shot.prompt, /没有人坐上去、驾驶/u); assert.match(shot.prompt, /照片里没有的座椅、方向盘、把手不要加上去/u); }
        else { assert.match(shot.prompt, /不露脸/u); assert.match(shot.prompt, /不融在一起/u); }
        assert.match(shot.prompt, /不复制、不分身/u);
        // A pressure washer wets the floor with clean water; every other cleaning shot keeps it dry with no liquid.
        if (shot.cleaning) assert.equal(/不凭空出现任何液体/u.test(shot.prompt), !device.wet, `${device.id}/${shot.pointId} liquid rule`);
        assert.doesNotMatch(shot.prompt, /倒回/u);
      }
    }
  }
}
// The plan: one shot per selling point, a cleaning shot when none was picked, fillers for short lists.
{
  const plan = real.planRealShoot({ ...base, pointIds: ['water', 'lift', 'obstacle'], extraImageIds: ['x'] });
  assert.equal(plan.pipelineVersion, 6); assert.equal(plan.imageCount, 2, 'the 定妆照 and the scene picture'); assert.equal(plan.productImages, 2); assert.equal(plan.sheet, true);
  assert.deepEqual(plan.shots.map((shot) => shot.pointId), ['clean', 'water', 'lift', 'obstacle'], 'no cleaning point picked: the cleaning shot leads');
  assert.equal(plan.shots.reduce((sum, shot) => sum + shot.seconds, 0), 30);
  assert.deepEqual(plan.shots.map((shot) => shot.place), ['venue', 'other', 'other', 'venue']);
  assert.match(plan.shots[0].prompt, /图1、图2是这台机器不同角度的真实产品照片/u);
  assert.match(plan.shots[0].prompt, /图3是同一台机器的四视角定妆图/u, 'the 定妆照 follows the real photos');
  assert.match(plan.shots[0].prompt, /图4是这个场地/u, 'the scene picture comes last');
  assert.doesNotMatch(plan.shots[1].prompt, /是这个场地/u, 'a station shot does not use the venue picture');
  assert.match(plan.shots[0].prompt, /只有工作部件实际经过之后/u);
  assert.match(plan.shots[0].prompt, /发暗的油渍/u);
  assert.doesNotMatch(plan.shots[1].prompt, /清洁规则/u);
  assert.match(plan.platePrompt, /空无一人，没有任何机器设备/u);
  const short = real.planRealShoot({ ...base, durationSeconds: 60, pointIds: [] });
  assert.equal(short.shots.length, catalog.MIN_SHOTS[60]); assert.ok(short.shots.every((shot) => shot.seconds === 10));
  assert.equal(new Set(short.shots.map((shot) => shot.caption)).size, short.shots.length, 'filler shots do not repeat a subtitle');
  const full = real.planRealShoot({ ...base, durationSeconds: 15, pointIds: ['water', 'lift', 'charge'] });
  assert.equal(full.shots.length, 3, 'a full list keeps its points without an extra shot');
  assert.equal(full.imageCount, 1, 'no shot in the venue: only the 定妆照, no scene picture is made or paid for');
  assert.ok(real.plannedCaptions(full).every((cue, i, all) => cue.end > cue.start && (!i || cue.start >= all[i - 1].end)));
  const bad = (change, pattern) => assert.throws(() => real.planRealShoot({ ...base, ...change }), pattern);
  bad({ durationSeconds: 20 }, /15、30、45或60秒/u);
  bad({ deviceId: 'drone' }, /设备类型/u);
  bad({ sceneIds: ['hotel'], deviceId: 'robot_outdoor', floorId: 'asphalt', dirtIds: ['leaves'] }, /适用场景/u);
  bad({ floorId: 'carpet' }, /地面材质/u);
  bad({ dirtIds: [] }, /一到两种/u); bad({ dirtIds: ['oil', 'water', 'dust'] }, /一到两种/u); bad({ dirtIds: ['leaves'] }, /一到两种/u);
  bad({ pointIds: ['easy'] }, /不适用/u);
  bad({ durationSeconds: 15, pointIds: ['water', 'lift', 'charge', 'gate'] }, /最多选3个/u);
  bad({ extraImageIds: ['a', 'b', 'c'] }, /最多3张/u);
}
// The time estimate: defaults, then this computer's own speed; shots share three slots.
{
  assert.equal(slotFinish([100, 100, 100, 100], 3), 200);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxi-eta-'));
  try {
    const plan = real.planRealShoot({ ...base, pointIds: ['water', 'lift'] });
    const task = { plan, status: 'imaging', images: {}, shots: plan.shots.map(() => ({})), operations: {}, sheetConfirmedAt: '2026-11-19T10:00:00Z' };
    const video = (seconds) => DEFAULTS.videoBase + DEFAULTS.videoPerSecond * seconds;
    // Before the 定妆照 is confirmed only that picture is counted.
    assert.equal(estimateTask({ ...task, status: 'uploading', sheetConfirmedAt: undefined }, readTimings(root)), DEFAULTS.upload + DEFAULTS.image);
    assert.equal(estimateTask(task, readTimings(root)), DEFAULTS.image + video(10) + DEFAULTS.finish);
    assert.equal(estimateTask({ ...task, status: 'awaiting_sheet' }, readTimings(root)), null, 'no estimate while waiting for the customer');
    assert.equal(estimateTask({ ...task, status: 'needs_attention' }, readTimings(root)), null);
    recordTiming(root, 'video', { out: 10, seconds: 400 }); recordTiming(root, 'image', 30); recordTiming(root, 'image', -5); recordTiming(root, 'finish', 20);
    assert.deepEqual(readTimings(root).image, [30], 'nonsense times are not kept');
    assert.equal(estimateTask(task, readTimings(root)), 30 + 400 + 20);
    // A shot already in progress counts down from when it was ordered.
    const now = Date.parse('2026-11-19T10:00:00Z');
    const running = { ...task, status: 'generating', images: { plate: { file: 'x' } },
      shots: plan.shots.map((_, i) => ({ providerTaskId: `t${i}`, submittedAt: new Date(now - 100000).toISOString() })) };
    assert.equal(estimateTask(running, readTimings(root), { now }), 300 + 20);
    // Past the estimate it never goes below a short wait.
    const late = { ...running, shots: running.shots.map((shot) => ({ ...shot, submittedAt: new Date(now - 4000000).toISOString() })) };
    assert.equal(estimateTask(late, readTimings(root), { now }), 15 + 20);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// AI 导演 (2026-11-19): the customer gives a name, a place and selling points (picked or written); the shot
// list is fixed up front so the price holds, and the director's answer is checked before anything is paid for.
const aiBase = { mode: 'product', durationSeconds: 30, productName: 'DZ95X 洗地机器人', sceneIds: ['factory'] };
// These cases check the real-2 flow that videos started before real-3 still run (no storyboard); real-3 is tested below.
// Plans made before real-4 led with a cleaning shot whenever none was picked and there was room (real-4 only fills a missing minimum).
const oldShots = (plan) => {
  const seconds = plan.shots.reduce((sum, shot) => sum + shot.seconds, 0);
  if (plan.shots.some((shot) => shot.cleaning) || plan.shots.length >= catalog.POINT_LIMIT[seconds]) return plan;
  const rows = [{ pointId: 'clean', title: '清洁效果', caption: '走过的地方 干干净净', narration: '', place: 'venue', cleaning: true, custom: false, filler: false, prompt: '' }, ...plan.shots];
  let cursor = 0;
  const shots = rows.map((row, index) => { const length = Math.floor(seconds / rows.length) + (index < seconds % rows.length ? 1 : 0);
    const shot = { ...row, index, seconds: length, startSecond: cursor, endSecond: cursor + length }; cursor += length; return shot; });
  return { ...plan, shots };
};
const legacyPlan = ({ storyboard, keyframes, realScene, sceneStep, ...plan }) => oldShots(plan);
// real-3 cases (storyboard, no shared place photo): plans made before real-4.
const real3Plan = ({ realScene, sceneStep, ...plan }) => { const old = oldShots(plan); return { ...old, keyframes: old.shots.length }; };
const planDirected = (input) => legacyPlan(ai.planDirected(input));
const direction = (plan, overrides = {}) => JSON.stringify({ machine: '自主行驶的洗地机器人，底部滚刷和后部刮条', operator: 'none', wet: false, floor: '旧环氧地坪', dirt: '油污和铁屑',
  plate: '工厂仓储通道，两侧货架和周转箱，环氧地坪上有油污和铁屑，顶灯偏冷', shots: plan.shots.map((shot, i) => ({ title: shot.title, caption: shot.caption || `自己会干活${i + 1}`, venue: shot.pointId !== 'lift',
    camera: 'side', action: '沿通道匀速向前清洁地面', start: '机器在通道中间距手机约4米，车头朝画面右边，前方地面有浮灰', end: '机器沿直线开过约三米，距手机约4米，车头朝画面右边，经过的地方略微变亮', timeline: '0到5秒：机器匀速直行约三米，不转弯；全程车身不变形，不碰任何东西', proof: shot.pointId === 'lift' ? '机器自己开进电梯门' : '身后留下一条干净带',
    prompt: `第${i + 1}镜：摄影机在机器斜后方同速跟随，机器沿通道匀速前进，滚刷经过的地方油污消失露出环氧地坪本色，没经过的地方保持原样作对照。两侧是蓝色货架和灰色周转箱，地面有黄色地标线，光线是厂房顶上普通的白色工业灯，画面平实，像现场随手拍的设备演示。` })), ...overrides });
{
  assert.throws(() => planDirected({ ...aiBase, productName: ' ' }), /产品名称/u);
  assert.throws(() => planDirected({ ...aiBase, sceneIds: [] }), /使用场所/u);
  assert.throws(() => planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['wide', 'obstacle'], customPoints: ['洗拖一体', '免维护'] }), /最多3个卖点/u);
  // Any selling point may be picked, whatever the machine, and the customer's own words become a shot of their own.
  const plan = planDirected({ ...aiBase, pointIds: ['lift', 'obstacle'], customPoints: ['洗拖一体', '这是一条超过十个字宽的自己写的卖点'] });
  assert.equal(plan.director, 'ai'); assert.equal(plan.directed, undefined); assert.equal(plan.imageCount, 2);
  assert.deepEqual(plan.shots.map((shot) => shot.pointId), ['clean', 'lift', 'obstacle', 'custom_0', 'custom_1'], 'a cleaning shot leads when none was picked');
  assert.equal(plan.shots.reduce((sum, shot) => sum + shot.seconds, 0), 30);
  assert.equal(plan.shots[3].caption, '洗拖一体'); assert.equal(plan.shots[4].caption, '', 'a long point gets its subtitle from the director');
  assert.ok(plan.shots.every((shot) => shot.prompt === ''), 'no prompt before the director has seen the photos');
  // The brief carries the photos, the place and every shot, and asks for JSON only.
  const messages = ai.directorMessages({ plan, images: ['data:image/jpeg;base64,AA', 'data:image/jpeg;base64,BB'] });
  assert.equal(messages[1].content.filter((part) => part.type === 'image_url').length, 2);
  assert.match(messages[1].content.at(-1).text, /第5镜｜6秒｜卖点「这是一条超过十个字宽的自己写的卖点」/u);
  assert.match(messages[0].content, /只输出一个 JSON/u); assert.match(messages[0].content, /不要在提示词里写“水/u);
  // A good answer becomes five prompts with the pictures named, the proven rules appended and the lift shot outside the venue.
  const directed = ai.applyDirection(plan, ai.parseDirection(['```json', direction(plan), '```'].join('\n'), plan));
  assert.equal(directed.directed, true); assert.equal(directed.operator, 'none');
  assert.equal(directed.shots[1].place, 'other'); assert.equal(directed.imageCount, 2);
  for (const shot of directed.shots) {
    assert.match(shot.prompt, /图1是这台机器的真实产品照片，图2是同一台机器的四视角定妆图/u);
    assert.equal(/图3是拍摄现场/u.test(shot.prompt), shot.place === 'venue');
    assert.match(shot.prompt, /一镜到底/u); assert.match(shot.prompt, /不倒着走/u); assert.match(shot.prompt, /没有人坐上去/u); assert.match(shot.prompt, /不复制、不分身/u);
    assert.ok([...shot.prompt].length <= ai.PROMPT_LIMIT);
  }
  assert.match(directed.platePrompt, /空无一人，没有任何机器设备/u);
  // What a director naturally writes is reworded, not sent back; a real description of liquid is sent back with the reason.
  assert.equal(ai.reword('红色滚刷与黑色吸水扒紧贴地面，干净处干燥平整，无任何水渍、湿痕或反光。画面无文字、商标、水渍或泡沫。'), '红色滚刷与黑色后部刮条紧贴地面，干净处干燥平整，无反光。画面无文字、商标。');
  // Review of #313: floors named with 水 are not liquid; the 自动上下水 station shot may mention water.
  assert.equal(ai.reword('没有杂物的水泥地面，没有划痕的水磨石台阶。'), '没有杂物的水泥地面，没有划痕的水磨石台阶。');
  const station = planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['water'] });
  assert.match(ai.directorMessages({ plan: station, images: [] })[1].content.at(-1).text, /污水被抽走/u, 'the station hint keeps its water');
  const stationAnswer = JSON.parse(direction(station)); stationAnswer.shots[station.shots.findIndex((shot) => shot.pointId === 'water')].prompt += '透明管里清水灌进机器、污水被抽走。';
  assert.doesNotThrow(() => ai.parseDirection(JSON.stringify(stationAnswer), station));
  const oily = planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['dry'] });
  assert.doesNotMatch(ai.directorMessages({ plan: oily, images: [] })[1].content.at(-1).text.split('\n').find((line) => line.includes('洗完即干')).split('常见拍法')[1], /水渍|水痕/u, 'no liquid words in other hints');
  const wet = JSON.parse(direction(plan)); wet.shots[0].prompt += '机器把地上的污水吸进去。';
  assert.throws(() => ai.parseDirection(JSON.stringify(wet), plan), (e) => e.code === 'product_video_direction_invalid' && /第1镜提示词里写了「污水」/u.test(e.message));
  assert.doesNotThrow(() => ai.parseDirection(JSON.stringify({ ...wet, wet: true }), plan), 'a washer may show clean water');
  assert.throws(() => ai.parseDirection(direction(plan, { shots: JSON.parse(direction(plan)).shots.slice(1) }), plan), /必须正好 5 镜/u);
  assert.throws(() => ai.parseDirection(direction(plan, { operator: 'robot' }), plan), /operator/u);
  // 2026-11-21 实拍 45 秒两个清洁镜头字幕相同：补位镜头各有字幕和机位，导演给出重复字幕要重写。
  for (const [seconds, pointIds] of [[45, ['sweep', 'edge', 'charge']], [60, []], [60, ['wide']], [15, []]]) {
    const filled = planDirected({ ...aiBase, durationSeconds: seconds, pointIds });
    assert.equal(new Set(filled.shots.map((shot) => shot.caption)).size, filled.shots.length, `${seconds}秒 ${pointIds.join('+') || '不选卖点'}：每镜默认字幕不同`);
    const cameras = filled.shots.filter((shot) => shot.filler).map((shot) => shot.camera);
    assert.ok(cameras.every(Boolean) && new Set(cameras).size === cameras.length, 'each extra cleaning shot has its own camera');
  }
  // 2026-11-21 实拍：油污写成「半透明黏稠」一滩，被画成液体、被机器拖开；导演要重写成渗进地面的旧油斑。
  const oilPuddle = JSON.parse(direction(plan)); oilPuddle.shots[0].prompt += '一块半透明黏稠状的暗褐色油渍。';
  assert.throws(() => ai.parseDirection(JSON.stringify(oilPuddle), plan), /第1镜提示词里写了「黏稠|第1镜提示词里写了「半透明/u);
  assert.throws(() => ai.parseDirection(direction(plan, { dirt: '暗褐色半透明黏着斑块' }), plan), /dirt 里写了「半透明」/u);
  assert.match(ai.directorMessages({ plan, images: ['data:x'] }).map((m) => JSON.stringify(m.content)).join(''), /渗进地面、颜色发暗的旧油斑/u);
  // Review of 1.3.50: only a clause that says oil or a stain is liquid is sent back.
  assert.doesNotThrow(() => ai.parseDirection(direction(plan, { plate: '工厂仓储通道，入口挂着半透明PVC门帘，环氧地坪上有发暗的旧油斑，顶灯偏冷' }), plan), 'a translucent curtain is not oil');
  const echoed = JSON.parse(direction(plan)); echoed.shots[0].prompt += '油斑不是黏稠的液体，没有一滩油。';
  assert.doesNotThrow(() => ai.parseDirection(JSON.stringify(echoed), plan), 'saying what the oil is not is fine');
  // A filler skips a caption the customer already wrote; captions that differ only in spaces count as the same.
  const ownWords = planDirected({ ...aiBase, durationSeconds: 60, customPoints: ['整片场地 一遍搞定', '整片场地 一遍搞定'] });
  assert.equal(new Set(ownWords.shots.map((shot) => shot.caption.replace(/\s+/gu, ''))).size, ownWords.shots.length, 'no repeated default caption');
  const spaced = JSON.parse(direction(plan)); spaced.shots[1].caption = spaced.shots[0].caption.replace(/(.)/u, '$1 ');
  assert.throws(() => ai.parseDirection(JSON.stringify(spaced), plan), /和第1镜重复/u);
  // 2026-11-21 实拍 60 秒 DZ95X：产品照刮条是收起的，视频照搬成悬空（用户：刮条没放下去就假）。
  assert.match(ai.directorMessages({ plan, images: ['data:x'] })[0].content, /后部刮条整条落地.*柔和的光泽.*宽阔开敞/su, 'director knows squeegee down, sheen, open space');
  assert.match(ai.reviewRequest({ plan: directed, images: ['a'], sheets: ['c'] }).messages[0].content, /刮条或刷子却明显悬空/u);
  const twice = JSON.parse(direction(plan)); twice.shots[1].caption = twice.shots[0].caption;
  assert.throws(() => ai.parseDirection(JSON.stringify(twice), plan), /第2镜字幕「[^」]+」和第1镜重复/u);
  const long = JSON.parse(direction(plan)); long.shots[2].caption = '遇到障碍物会自己绕开走'; assert.throws(() => ai.parseDirection(JSON.stringify(long), plan), /超过10个汉字宽/u);
  assert.throws(() => ai.parseDirection('我觉得可以这样拍', plan), (e) => e.code === 'product_video_direction_invalid');
  // The AI check only reports; anything not clearly a problem counts as fine.
  assert.deepEqual(ai.parseReview('{"shots":[{"index":2,"ok":false,"issue":"第3格出现两台机器"},{"index":1,"ok":true}]}', directed).map(({ ok, issue }) => [ok, issue]),
    [[true, ''], [false, '第3格出现两台机器'], [true, ''], [true, ''], [true, '']]);
  assert.equal(ai.reviewRequest({ plan: directed, images: ['a', 'b'], sheets: ['c'] }).messages[1].content.length, 4);
  // real-3: every shot needs a camera and an action, every selling point a visible proof; unshowable is passed on.
  const board = real3Plan(ai.planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['lift'] }));
  const bare = JSON.parse(direction(board)); bare.shots.forEach((shot) => { delete shot.camera; delete shot.proof; });
  assert.throws(() => ai.parseDirection(JSON.stringify(bare), board), (e) => /camera 只能是/u.test(e.message) && /卖点「自己乘电梯」缺少 proof/u.test(e.message));
  const honest = JSON.parse(direction(board)); honest.shots[board.shots.findIndex((shot) => shot.pointId === 'lift')].unshowable = '画不出电梯里面';
  assert.equal(ai.parseDirection(JSON.stringify(honest), board).shots.find((shot) => shot.unshowable).unshowable, '画不出电梯里面');
  // real-4 (2026-11-27 正式流程、发版前验收): facing and distance are settled by the code from the camera and the move —
  // the director wrote 「车头朝左（沿过道向镜头方向驶来）」, ends farther than the start, 「车头朝画面右边（…回正）」 after an
  // obstacle, 「车头朝画面下方」 after a turn, and three rewrites did not fix it.
  const four = ai.planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['obstacle', 'narrow'] });
  const settledShots = (edit) => { const answer = JSON.parse(direction(four)); answer.shots[0].camera = 'toward'; edit(answer.shots); return ai.parseDirection(JSON.stringify(answer), four).shots; };
  const geo = settledShots((shots) => {
    shots[0].start = '机器在画面中间离手机约3米，车头朝画面右边，前方2.5米地上一个纸箱'; shots[0].end = '车头朝画面右边（即右转20度后回正），距手机约6米，纸箱在原位';
    shots[1].start = '机器在过道里距镜头2米，车头朝左（沿过道向镜头方向驶来），右侧是货架'; shots[1].end = '车头朝画面下方，机身侧面对手机，距手机约1.7米，转入横向通道';
  });
  assert.match(geo[0].start, /^车头朝手机，距手机约4\.5米；/u, 'toward starts facing the phone, far enough for the box to stand 2.5 m ahead');
  assert.match(geo[0].end, /^车头朝手机，距手机约1\.2米；纸箱在原位$/u, 'after the obstacle the facing returns and the end is past the box, closer to the phone');
  assert.match(geo[1].start, /^车头朝画面左边，距手机约2米；/u); assert.doesNotMatch(geo[1].start, /车头朝手机|驶来）/u);
  assert.match(geo[1].end, /^车头朝手机，距手机约1\.7米；转入横向通道$/u, 'a 90° turn from facing left ends facing the phone; the fighting words are gone');
  const awayShot = ai.settleGeometry({ pointId: 'clean', camera: 'away', start: '车尾朝手机，距手机约1.5米', end: '距手机约1米，开远' });
  assert.match(awayShot.end, /^车尾朝手机，距手机约3\.5米；开远$/u, 'an away shot ends farther');
  const toRight = ai.settleGeometry({ pointId: 'narrow', camera: 'toward', start: '距手机约4米，在过道里', end: '向画面右侧转过90度，距手机约3米', action: '到尽头向画面右侧转90度' });
  assert.match(toRight.end, /^车头朝画面右边，距手机约3米；/u, 'a turn from facing the phone goes to the side the move names');
  // Review of #374–#376: scene words with 侧面 stay; only facing phrases go.
  assert.match(ai.settleGeometry({ pointId: 'clean', camera: 'side', start: '车头朝画面左边，距手机约3米', end: '停在货架侧面旁边，露出左侧面的滚刷，机身侧面对着手机' }).end, /停在货架侧面旁边，露出左侧面的滚刷$/u);
  assert.match(ai.settleGeometry({ pointId: 'clean', camera: 'toward', start: '距手机约1米', end: '距手机约1米' }).start, /^车头朝手机，距手机约2\.5米；/u, 'a toward shot never starts at the phone');
  // A selling point without a template keeps its own filming hint for the director.
  const slope = ai.planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['slope'], customPoints: ['货架底下也能清'] });
  const slopeBrief = ai.directorMessages({ plan: slope, images: [] })[1].content.at(-1).text;
  assert.match(slopeBrief, /卖点「爬坡有力」｜[\s\S]*动作模板：清洁作业[\s\S]*这个卖点的拍法：/u); assert.match(slopeBrief, /客户自己写的卖点：先想清楚画面里看到什么/u);
  // The customer's new camera re-settles facing and distance; a new action drops the old props.
  const settledPlan = ai.applyDirection(four, ai.parseDirection(JSON.stringify(Object.assign(JSON.parse(direction(four)), { shots: JSON.parse(direction(four)).shots.map((row, i) => i ? row : { ...row, camera: 'toward', setup: '前方地上一个纸箱', start: '车头朝手机，距手机约5米，前方2.5米一个纸箱', end: '车头朝手机，距手机约1.2米，纸箱在原位' }) })), four));
  const turnedAway = ai.editShot(settledPlan, 0, { camera: 'away' }).plan.shots[0];
  assert.match(turnedAway.start, /^车尾朝手机，/u); assert.ok(ai.settleGeometry({ pointId: 'obstacle', camera: 'away', start: turnedAway.start, end: turnedAway.end }).end === turnedAway.end);
  const newMove = ai.editShot(settledPlan, 0, { action: '沿墙边匀速开过去' }).plan.shots[0];
  assert.equal(newMove.setup, ''); assert.match(newMove.start, /^车头朝手机，距手机约\d/u); assert.match(newMove.end, /^车头朝手机，距手机约[\d.]+米；/u);
  // A real-4 shot that falls back to the safe pass films the safe pass: start, end and timeline follow it.
  const safe4 = require('./real-shoot-crew.cjs').applySafeShots(settledPlan, { inventory: { sides: ['front'] }, risks: [{ index: 0, ok: false }] }).plan.shots[0];
  assert.equal(safe4.camera, 'toward'); assert.match(safe4.timeline, /沿一条直线匀速前进/u); assert.doesNotMatch(`${safe4.start}${safe4.end}${safe4.prompt}`, /纸箱/u);
  assert.match(safe4.end, /^车头朝手机，距手机约[\d.]+米；/u);
  assert.match(ai.directorMessages({ plan: four, images: [] })[1].content.at(-1).text, /动作模板：自动避障：开始画面——障碍物[\s\S]*动作模板：窄道灵活：[\s\S]*90度/u);
  assert.deepEqual(four.shots.map((shot) => shot.seconds), [8, 7], 'two functions in 15 seconds: no filler, 8 + 7 seconds');
}

// Prices: the scene picture, the footage with sound, and one redo of a shot and the picture.
const directDoc = 'wan3.0-video 模型价格 华北2（北京）<table>' + [['480P', '.3'], ['720P', '.6'], ['1080P', '1.2']].map(([r, v]) => `<tr><td>视频生成（${r}）</td><td>${v}</td><td>每秒</td></tr>`).join('') + '</table>';
const ttsDoc = 'qwen3-tts-flash 模型价格 华北2（北京）<table><tr><td>语音合成</td><td>0.8</td><td>每万字符</td></tr></table>';
const imagePrice = storyImagePrice({ success: true, data: { model_name: 'gpt-image-2.5-ext', version_resolution_prices: { a: { '1K': 0.02 } } } });
const videoPrice = parseDirectPrices(directDoc, ttsDoc);
const prices = () => ({ ...videoPrice, storyPipeline: true, resolution: '480p', audio: true, videoCnyPerSecond: videoPrice.rates['480p'].audio, imageModel: 'gpt-image-2.5-ext',
  ...imagePrice, fxCnyPerUsd: 8, storyReserveCny: 0.2, asrReserveCny: 1, checkedAt: new Date().toISOString() });
assert.equal(validPrices(prices()), true);
{
  const quote = quotePlan(real.planRealShoot({ ...base, pointIds: ['water', 'lift'] }), prices(), 0);
  // 30 s × 0.3 + one picture 0.16, plus one picture and the longest shot (10 s) kept for a redo.
  // 30 s × 0.3 + 定妆照 and scene picture 2 × 0.16, plus both 定妆照 redos, one picture redo and the longest shot (10 s).
  assert.equal(quote.maximumCny, 12.80); assert.equal(quote.videoAudio, true);
}

// The official price page arrives in network chunks; a Chinese character split between two chunks
// must not turn into garbage (it made quotes fail now and then, 2026-11-19).
async function priceChunks() {
  const https = require('node:https'), { EventEmitter } = require('node:events'), original = https.get;
  const page = Buffer.from(directDoc, 'utf8'), cut = page.indexOf(Buffer.from('视频生成')) + 1;
  assert.ok(cut > 0, 'the test page must contain a Chinese character to split');
  https.get = (url, options, callback) => {
    const response = new EventEmitter(); response.statusCode = 200; response.destroy = () => {};
    const request = new EventEmitter(); request.destroy = () => {};
    setImmediate(() => { callback(response); response.emit('data', page.subarray(0, cut)); response.emit('data', page.subarray(cut)); response.emit('end'); });
    return request;
  };
  try { assert.equal((await require('./product-video-pricing.cjs').readText('https://example.invalid/')), directDoc); }
  finally { https.get = original; }
  assert.equal(parseDirectPrices(directDoc, ttsDoc).rates['720p'].audio, 0.6);
}
async function run() {
  await priceChunks();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxi-real-shoot-'));
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const clip = Buffer.alloc(2048); clip.write('ftyp', 4, 'ascii');
  const posts = [], videoTasks = new Map();
  let maxRunning = 0, failVideo = '', throttleOnce = false, unknownBusyOnce = false, badCaptionsOnce = false, failSheetOnce = false, riskCalls = 0, riskAlways = false, riskBadSecond = false, reviewExtraOnce = false, failRedoArmed = false, failNextVideo = false;
  // 导演组 (crew-2): the analyst, the site survey and the risk review answer on the director's route.
  const CREW_SYSTEM = /^你是(?:商用清洁设备的产品分析师|拍摄前的场地勘察|视频开拍前的风险审查)/u;
  const isDirect = (p) => p.route === ai.DIRECTOR_ROUTE && !/视频质检员/u.test(p.body.messages[0].content) && !CREW_SYSTEM.test(p.body.messages[0].content);
  const imageTasks = new Map();
  let directorReceipt, directorRecovered = false;
  const running = () => [...videoTasks.values()].filter((task) => task.status === 'running').length;
  const provider = {
    imageUploadBody: (file) => ({ body: Buffer.from(path.basename(file)), headers: {} }), nodeOf: (p) => p?.output || p, taskIdOf,
    resultUrl: (p, kind) => `https://fixture.example/${p.task_id}.${kind === 'images' ? 'png' : 'mp4'}`,
    download: async (url, dest) => fs.writeFileSync(dest, url.endsWith('.png') ? Buffer.concat([png, Buffer.from(url)]) : clip),
    request: async (route, request = {}) => {
      if (request.method === 'POST') {
        if (route.includes('video-synthesis') && unknownBusyOnce && running() > 0) {
          unknownBusyOnce = false;
          // Busy, but the answer could not be read: the request may have gone through.
          throw Object.assign(new Error('服务返回的数据无法识别。'), { code: 'digital_human_response_invalid', status: 429, outcomeUnknown: true });
        }
        if (route.includes('video-synthesis') && throttleOnce && running() > 0) {
          throttleOnce = false;
          throw Object.assign(new Error('服务未完成请求：Throttling'), { code: 'digital_human_provider_error', status: 429 });
        }
        posts.push({ route, body: request.body });
        if (route === ai.DIRECTOR_ROUTE) {
          const text = request.body.messages[1].content.at(-1).text, system = request.body.messages[0].content;
          if (/视频质检员/u.test(system) && reviewExtraOnce) { reviewExtraOnce = false; if (failRedoArmed) { failRedoArmed = false; failNextVideo = true; } return { choices: [{ message: { content: '{"shots":[{"index":1,"ok":false,"issue":"第5格机器身后冒出一个黑色箱体","extra":true}]}' } }] }; }
          if (/视频质检员/u.test(system)) return { choices: [{ message: { content: '{"shots":[{"index":3,"ok":false,"issue":"第4格出现两台机器"}]}' } }] };
          if (/产品分析师/u.test(system) && !/风险审查/u.test(system)) return { choices: [{ message: { content: JSON.stringify({ sides: ['front', 'left', 'nonsense'], parts: [{ name: '轮子', count: '左侧2个（前1后1）', where: '车身下方' }], size: 'large', sizeNote: '约长1.6米、宽0.9米', turning: '掉头需要约3米宽', sheetIssues: ['背面为 AI 推测'] }) } }] };
          if (/场地勘察/u.test(system)) return { choices: [{ message: { content: '{"widthM":12,"floor":"环氧地坪","dirt":"施工灰尘","zone":"中央通道直行","canTurn":false,"fits":true,"note":"只直行"}' } }] };
          if (/风险审查/u.test(system)) { riskCalls += 1; if (riskBadSecond && riskCalls === 2) return { choices: [{ message: { content: '不是 JSON' } }] }; return { choices: [{ message: { content: riskCalls === 1 || riskAlways ? '{"shots":[{"index":2,"ok":false,"risk":"要从后方跟拍，会露出没拍到的车尾","fix":"改成机器朝镜头直行"}]}' : '{"shots":[]}' } }] }; }
          const count = (text.match(/第\d+镜｜/gu) || []).length, plan = { shots: Array.from({ length: count }, (_, i) => ({ index: i, title: `镜${i + 1}`, caption: '', pointId: i === 1 ? 'lift' : 'x' })) };
          const answer = JSON.parse(direction(plan));
          if (!/上一次的结果不合格/u.test(text)) answer.shots[0].prompt += '地上的污水被吸走。';
          const response = { choices: [{ message: { content: JSON.stringify(answer) } }] };
          if (!directorReceipt) {
            directorReceipt = { id: request.operationId, response };
            throw Object.assign(new Error('director reply lost'), { outcomeUnknown: true });
          }
          return response;
        }
        if (route.endsWith('/uploads/images')) return { url: 'https://fixture.example/product.png' };
        if (route.includes('/images/')) { const task_id = `img_${posts.length}`; imageTasks.set(task_id, request.body.prompt); return { task_id }; }
        const task_id = `v_${videoTasks.size}`;
        videoTasks.set(task_id, { status: 'running', polls: 0, prompt: request.body.input.prompt, fail: failNextVideo }); failNextVideo = false;
        maxRunning = Math.max(maxRunning, running());
        return { output: { task_id } };
      }
      if (directorReceipt && route === `/operations/${directorReceipt.id}`) {
        directorRecovered = true; return directorReceipt.response;
      }
      const task_id = route.split('/').pop().split('?')[0];
      if (route.startsWith('/bailian/')) {
        const task = videoTasks.get(task_id); task.polls += 1;
        // Each shot needs two looks, so several are in progress at the same time.
        if (task.polls < 2) return { output: { task_id, task_status: 'RUNNING' } };
        const failed = task.fail || (failVideo && task.prompt.includes(failVideo)); if (failed && !task.fail) failVideo = '';
        task.status = failed ? 'failed' : 'done';
        return failed ? { output: { task_id, task_status: 'FAILED', message: '内容未通过' } } : { output: { task_id, task_status: 'SUCCEEDED', video_url: `https://fixture.example/${task_id}.mp4` } };
      }
      // A 定妆照 can fail once (review of #310): only that picture is ordered again.
      if (failSheetOnce && /产品定妆设定图/u.test(imageTasks.get(task_id) || '')) { failSheetOnce = false; return { task_id, status: 'failed', error: '内容未通过' }; }
      return { task_id, status: 'completed' };
    }
  };
  let rendered = null;
    const settled = []; let openRuns = [];
  let priceOffline = false;
  const service = createProductVideoService({ rootDir: root, provider, pollMs: 1, readPrices: async () => { if (priceOffline) throw new Error('fixture-price-offline'); return prices(); },
    gatewayClient: { settleBillingJob: (job, outcome) => settled.push(`${job} ${outcome}`), unsettledBillingJobs: () => openRuns, isEnabled: () => true, initialize: async () => ({ ready: true, capabilities: { apimart: true, bailian: true, bailian_video: true } }) },
    mediaTools: {
      referenceJpeg: async ({ source, destination }) => fs.writeFileSync(destination, fs.readFileSync(source)),
      normalizeAndAssemble: async ({ shots, destination }) => { assert.ok([15, 30].includes(shots.reduce((sum, shot) => sum + shot.seconds, 0))); fs.writeFileSync(destination, clip); },
      renderCaptioned: async ({ destination, captions }) => { rendered = captions; fs.writeFileSync(destination, clip); },
      buildPlannedCaptions: (input) => {
        if (badCaptionsOnce) { badCaptionsOnce = false; throw Object.assign(new Error('字幕过长'), { code: 'product_video_caption_too_long' }); }
        return require('./product-video-media.cjs').buildPlannedCaptions(input);
      },
      extractAudio: async () => { throw new Error('无人实拍不做语音识别'); },
      shotContactSheet: async ({ destination }) => fs.writeFileSync(destination, png)
    } });
  const until = async (id, predicate) => {
    for (let i = 0; i < 400; i += 1) { const task = service.get(id); if (predicate(task)) return task; await service.refresh(id); await new Promise((resolve) => setTimeout(resolve, 3)); }
    throw new Error('not reached: ' + JSON.stringify(service.get(id)).slice(0, 600));
  };
  // A video planned before real-3 (no storyboard): the plan on disk is made to look like one.
  const legacyCreate = async (input) => {
    const created = await service.create(input), file = path.join(root, created.id, 'task.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')); saved.plan = legacyPlan(saved.plan); saved.shots = saved.plan.shots.map(() => ({})); fs.writeFileSync(file, JSON.stringify(saved));
    return service.get(created.id);
  };
  const real3Create = async (input) => {
    const created = await service.create(input), file = path.join(root, created.id, 'task.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')); saved.plan = real3Plan(saved.plan); saved.shots = saved.plan.shots.map(() => ({})); fs.writeFileSync(file, JSON.stringify(saved));
    return service.get(created.id);
  };
  try {
    const caps = await service.capabilities();
    assert.equal(caps.real.ready, true, 'no story writer or speech recognition is needed');
    // The page offers the places and every selling point; the AI director works out the machine from the photos.
    assert.ok(caps.catalog.scenes.length >= 9 && caps.catalog.points.length > 10 && caps.catalog.customLimit === 3 && caps.timing.shotSlots === 3);
    const photo = (name) => { const file = path.join(root, name); fs.writeFileSync(file, Buffer.concat([png, Buffer.from(name)])); return service.importImage(file); };
    const front = photo('front.png'), side = photo('side.png');
    await assert.rejects(service.create({ ...base, style: 'story', imageId: front.id, deviceId: 'robot_scrubber' }), (e) => e.code === 'product_video_invalid_input');
    await assert.rejects(service.create({ ...base, style: 'real', imageId: front.id, extraImageIds: [front.id] }), /不能重复/u);
    const draft = await legacyCreate({ ...base, style: 'real', imageId: front.id, extraImageIds: [side.id], pointIds: ['water', 'lift', 'obstacle', 'edge'] });
    assert.equal(draft.realPipeline, true); assert.equal(draft.plan.shots.length, 4);
    assert.equal(draft.etaSeconds, null, 'a draft has no countdown');
    failVideo = '自己乘电梯'; throttleOnce = true; failSheetOnce = true;
    priceOffline = true;
    const beforeOffline = posts.length;
    await assert.rejects(service.start(draft.id));
    assert.equal(service.get(draft.id).status, 'draft');
    assert.equal(posts.length, beforeOffline);
    priceOffline = false;
    await service.start(draft.id);
    let failed = await until(draft.id, (t) => t.status === 'needs_attention');
    assert.equal(failed.errorCode, 'product_video_image_failed'); assert.match(failed.error, /定妆照没有画成/u);
    await service.retryShot(draft.id);
    let task = service.get(draft.id);
    assert.ok(['uploading', 'imaging'].includes(task.status)); assert.ok(task.etaSeconds > 0 && Date.parse(task.estimatedFinishAt) > Date.now());
    // The 定妆照 comes first and waits for the customer; nothing else is paid for meanwhile.
    task = await until(draft.id, (t) => t.status === 'awaiting_sheet');
    assert.equal(task.statusLabel, '请确认定妆照'); assert.equal(task.etaSeconds, null); assert.deepEqual(task.imagesReady, { sheet: true, plate: false });
    assert.equal(posts.filter((p) => p.route.includes('video-synthesis')).length, 0);
    // The side photo goes to the 定妆照 too, so its back view is not invented from the front alone.
    const sheetOrders = posts.filter((p) => p.route.includes('/images/generations') && /产品定妆设定图/u.test(p.body.prompt));
    assert.equal(sheetOrders.at(-1).body.image_urls.length, 2); assert.match(sheetOrders.at(-1).body.prompt, /2张参考图/u);
    await service.redoSheet(draft.id); task = await until(draft.id, (t) => t.status === 'awaiting_sheet');
    assert.equal(task.sheetRedos, 1);
    assert.match((await service.imageMedia(draft.id, 'sheet')).dataUrl, /^data:image\/jpeg;base64,/u);
    await service.redoSheet(draft.id); task = await until(draft.id, (t) => t.status === 'awaiting_sheet');
    await assert.rejects(service.redoSheet(draft.id), (e) => e.code === 'product_video_sheet_retry_limit');
    await service.confirmSheet(draft.id);
    // The failed shot is redone by itself, once, automatically; the others are kept.
    task = await until(draft.id, (t) => t.status === 'completed');
    assert.ok(maxRunning >= 2 && maxRunning <= 3, `shots are filmed a few at a time (${maxRunning})`);
    const images = posts.filter((p) => p.route.includes('/images/generations'));
    assert.equal(images.length, 5, 'the 定妆照 four times (failed, retried, two redos) and one scene picture');
    assert.equal(images[0].body.image_urls.length, 2); assert.equal(images[4].body.image_urls, undefined);
    const videos = posts.filter((p) => p.route.includes('video-synthesis')).map((p) => p.body);
    assert.equal(videos.length, 5, 'four shots and one redo');
    assert.ok(videos.every((b) => b.parameters.audio === true && b.parameters.resolution === '480P'));
    const byPoint = (name) => videos.find((b) => b.input.prompt.includes(`展示「${name}」`));
    assert.equal(byPoint('自动避障').input.media.length, 4, 'two product photos, the 定妆照 and the scene picture');
    assert.equal(byPoint('自动上下水').input.media.length, 3, 'a station shot uses the product photos and the 定妆照');
    assert.equal(task.shotsReady.every(Boolean), true);
    assert.deepEqual(rendered.cues.map((cue) => cue.text), draft.plan.shots.map((shot) => shot.caption));
    assert.ok(rendered.cues.every((cue) => cue.lines.length === 1));
    assert.equal(task.progress, 100); assert.equal(task.etaSeconds, null); assert.equal(task.canExport, true);
    assert.ok(task.quote.reservedCny <= task.quote.budgetCny + 1e-9, 'spending stays within the quoted allowance');
    assert.ok(readTimings(root).video.length >= 4 && readTimings(root).finish.length === 1, 'real step times are kept for the next estimate');
    // Review fixes: subtitles of this mode are redone by assembling again (no speech recognition), and a busy
    // answer whose outcome is unknown pauses at once, keeping its receipt instead of ordering again.
    badCaptionsOnce = true; unknownBusyOnce = true;
    const second = await legacyCreate({ ...base, durationSeconds: 15, style: 'real', imageId: front.id, pointIds: ['water', 'charge', 'lift'] });
    assert.equal(second.plan.imageCount, 1);
    await service.start(second.id);
    await until(second.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(second.id);
    let paused = await until(second.id, (t) => t.status === 'outcome_unknown');
    assert.equal(posts.filter((p) => p.route.includes('/images/generations')).length, 6, 'only its 定妆照 (five before it): no scene picture for a video without venue shots');
    // The receipt says the request went through; nothing is sent again.
    const fixedFile = path.join(root, second.id, 'task.json'), saved = JSON.parse(fs.readFileSync(fixedFile, 'utf8'));
    const pending = Object.values(saved.operations).find((op) => !op.response);
    assert.ok(pending, 'the unknown request keeps its receipt');
    provider.request = ((original) => async (route, request = {}) => route === `/operations/${pending.id}` ? { output: { task_id: 'v_recovered' } } : original(route, request))(provider.request);
    videoTasks.set('v_recovered', { status: 'running', polls: 0, prompt: '' });
    paused = await until(second.id, (t) => t.status === 'needs_attention');
    assert.equal(paused.errorCode, 'product_video_caption_too_long'); assert.equal(paused.retryLabel, '重新合成');
    const savedShots = () => JSON.parse(fs.readFileSync(fixedFile)).shots.map(
      shot => [shot.providerTaskId, fs.readFileSync(path.join(root, shot.file)).toString('base64')]);
    const originals = savedShots(), paidCount = posts.length;
    await service.retryShot(second.id);
    const done = await until(second.id, (t) => t.status === 'completed');
    assert.equal(posts.filter((p) => p.route.includes('/asr/')).length, 0, 'no speech recognition is ever bought');
    assert.deepEqual(savedShots(), originals);
    assert.equal(posts.length, paidCount);
    assert.ok(done.canExport);
    // A video planned before the 定妆照 step (no plan.sheet) runs as it did: no 定妆照, no waiting.
    const legacy = await legacyCreate({ ...base, durationSeconds: 15, style: 'real', imageId: front.id, pointIds: ['wide'] });
    const legacyFile = path.join(root, legacy.id, 'task.json'), legacyTask = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    delete legacyTask.plan.sheet; legacyTask.plan.imageCount = 1; fs.writeFileSync(legacyFile, JSON.stringify(legacyTask));
    const sheetsBefore = posts.filter((p) => /产品定妆设定图/u.test(p.body?.prompt || '')).length;
    await service.start(legacy.id);
    const legacyDone = await until(legacy.id, (t) => t.status === 'completed');
    assert.equal(posts.filter((p) => /产品定妆设定图/u.test(p.body?.prompt || '')).length, sheetsBefore, 'no 定妆照 for an older plan');
    assert.equal(legacyDone.sheetStep, false);
    // AI 导演: name, place and selling points only. After the 定妆照 the director looks at the photos (sent
    // back once with the reason), then the scene picture, the shots, the AI check, and one shot redone on request.
    const postsBefore = posts.length;
    const directedDraft = await legacyCreate({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'DZ95X 洗地机器人', sceneIds: ['factory'],
      imageId: front.id, pointIds: ['lift'], customPoints: ['洗拖一体'] });
    assert.equal(directedDraft.directorStep, true); assert.equal(directedDraft.directed, false);
    assert.ok(directedDraft.quote.maximumCny > 0 && directedDraft.quote.directorCny === 0.85, 'the director, the crew (three risk reviews, two rounds of rewrites) and the check are in the quote');
    assert.equal(directedDraft.plan.crew, ai.CREW);
    riskCalls = 0; await service.start(directedDraft.id);
    await until(directedDraft.id, (t) => t.status === 'awaiting_sheet');
    assert.equal(posts.slice(postsBefore).filter(isDirect).length, 0, 'the director waits for the confirmed 定妆照');
    // ① 产品分析师 looks at the photos and the 定妆照 before the customer confirms it; what it found is on the page.
    const analysed = await service.get(directedDraft.id);
    assert.equal(posts.slice(postsBefore).filter((p) => /产品分析师/u.test(p.body.messages?.[0]?.content || '')).length, 1);
    assert.deepEqual(analysed.crew.sides, ['正面/车头', '左侧']); assert.equal(analysed.crew.hiddenSides, '背面/车尾'); assert.deepEqual(analysed.crew.sheetIssues, ['背面为 AI 推测']);
    await service.confirmSheet(directedDraft.id);
    const directedDone = await until(directedDraft.id, (t) => t.status === 'completed');
    const mine = posts.slice(postsBefore);
    const directs = mine.filter(isDirect);
    assert.equal(directs.length, 3, 'an answer with liquid in it is written once more, then once for the risk review');
    assert.match(directs[0].body.messages[1].content.at(-1).text, /导演组的报告[\s\S]*没拍到：背面\/车尾/u, 'the director is told which side nobody photographed');
    assert.match(directs[2].body.messages[1].content.at(-1).text, /风险审查：第2镜要从后方跟拍/u, 'the risky shot goes back to the director with the reason');
    assert.equal(mine.filter((p) => /场地勘察/u.test(p.body.messages?.[0]?.content || '')).length, 1, 'the scene picture is surveyed once');
    assert.equal(mine.filter((p) => /风险审查/u.test(p.body.messages?.[0]?.content || '')).length, 2, 'reviewed again after the rewrite, then filmed once nothing is flagged');
    assert.match(directs[0].body.messages[0].content, /清洁效果一定要被看见/u, 'the director is told the cleaned floor must be seen');
    assert.match(directs[0].body.messages[0].content, /开荒保洁就是新建或刚装修完的场地/u, 'an abstract selling point is turned into something visible');
    assert.match(mine.find((p) => /视频质检员/u.test(p.body.messages?.[0]?.content || '')).body.messages[0].content, /部件清单[\s\S]*轮子 左侧2个/u, 'the final check counts the parts');
    assert.equal(directedDone.crew.rewritten, true); assert.deepEqual(directedDone.crew.risks, []); assert.equal(directedDone.crew.survey.widthM, 12);
    assert.match(directs[1].body.messages[1].content.at(-1).text, /第1镜提示词里写了「污水」/u);
    assert.equal(directs[0].body.messages[1].content.filter((part) => part.type === 'image_url').length, 2, 'the product photo and the 定妆照');
    assert.equal(directedDone.directed, true); assert.match(directedDone.plan.machine, /洗地机器人/u);
    const directedVideos = mine.filter((p) => p.route.includes('video-synthesis'));
    assert.equal(directedVideos.length, 3);
    assert.ok(directedVideos.every((p) => /一镜到底/u.test(p.body.input.prompt) && /不倒着走/u.test(p.body.input.prompt)));
    assert.ok(directedVideos.every((p) => /画面里不能露出背面\/车尾/u.test(p.body.input.prompt)), 'every shot keeps the unphotographed side out of view');
    assert.equal(directedVideos.filter((p) => p.body.input.media.length === 3).length, 2, 'venue shots carry the scene picture');
    assert.deepEqual(directedDone.review.shots.map((shot) => shot.ok), [true, true, false]);
    assert.equal(directedDone.canRedoShot, true);
    assert.ok(directedDone.quote.reservedCny <= directedDone.quote.budgetCny + 1e-9);
    // The customer redoes the flagged shot: only that shot is ordered again, once.
    const ordersBefore = posts.filter((p) => p.route.includes('video-synthesis')).length;
    await assert.rejects(service.redoShot(directedDraft.id, 7), (e) => e.code === 'product_video_redo_unavailable');
    await service.redoShot(directedDraft.id, 2);
    const redone = await until(directedDraft.id, (t) => t.status === 'completed');
    assert.equal(posts.filter((p) => p.route.includes('video-synthesis')).length, ordersBefore + 1);
    assert.equal(redone.review.shots[2].redone, true); assert.equal(redone.canRedoShot, false);
    assert.ok(fs.existsSync(path.join(root, directedDraft.id, 'shot-2-before-redo.mp4')), 'the earlier take is kept');
    await assert.rejects(service.redoShot(directedDraft.id, 0), (e) => e.code === 'product_video_retry_limit');
    // crew-2: the customer writes the place and brings a photo of the real site. The site is surveyed before the
    // director writes (it sees the photo), nothing is drawn for it, and a shot still at risk after two rewrites is
    // filmed the safe way — no video is ever paid for with a flagged shot.
    const site = photo('site.png');
    await assert.rejects(service.create({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'X', sceneIds: ['factory'], sceneText: '仓库', imageId: front.id }),
      (e) => e.code === 'product_video_invalid_option', 'a picked place and a written one cannot both be sent');
    await assert.rejects(service.create({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'X', sceneText: '仓库', imageId: front.id, venueImageId: front.id }),
      (e) => e.code === 'product_video_invalid_input', 'the site photo is not one of the product photos');
    const ownDraft = await legacyCreate({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'SIBEN 无人驾驶洗地机', sceneText: '新建的物流仓库', venueImageId: site.id,
      imageId: front.id, extraImageIds: [side.id, photo('back.png').id, photo('top.png').id, photo('close.png').id], pointIds: ['lift'], customPoints: ['开荒保洁'] });
    assert.equal(ownDraft.plan.scene, '新建的物流仓库'); assert.deepEqual(ownDraft.plan.sceneIds, []); assert.equal(ownDraft.plan.venuePhoto, true); assert.equal(ownDraft.plan.imageCount, 1);
    const ownBefore = posts.length;
    riskCalls = 0; riskAlways = true;
    await service.start(ownDraft.id); await until(ownDraft.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(ownDraft.id);
    const ownDone = await until(ownDraft.id, (t) => t.status === 'completed');
    riskAlways = false;
    const own = posts.slice(ownBefore), ownDirects = own.filter(isDirect), system = (p) => p.body.messages?.[0]?.content || '';
    const surveyAt = own.findIndex((p) => /场地勘察/u.test(system(p)));
    assert.ok(surveyAt >= 0 && surveyAt < own.indexOf(ownDirects[0]), 'the real site is surveyed before the director writes');
    assert.match(system(own[surveyAt]), /客户在真实现场拍的照片/u);
    assert.match(ownDirects[0].body.messages[1].content.at(-1).text, /新建的物流仓库（客户自己写的）[\s\S]*【场景勘察】客户现场照片/u, 'the director gets the written place and the survey');
    assert.equal(ownDirects[0].body.messages[1].content.filter((part) => part.type === 'image_url').length, 7, 'five product photos (the AI director takes five), the 定妆照 and the site photo');
    assert.match(system(ownDirects[0]), /最后一张是客户在自己的真实现场拍的照片/u);
    assert.equal(own.filter((p) => p.route.includes('/images/generations') && !/产品定妆设定图/u.test(p.body.prompt || '')).length, 0, 'nothing is drawn for the site');
    assert.equal(own.filter((p) => /风险审查/u.test(system(p))).length, 3, 'reviewed after each of the two rewrites');
    assert.match(ownDirects.at(-1).body.messages[1].content.at(-1).text, /风险审查：第2镜/u);
    assert.equal(ownDirects.length, 4, 'the first answer (with liquid) is written again, then one rewrite per risk round');
    const ownOps = Object.keys(JSON.parse(fs.readFileSync(path.join(root, ownDraft.id, 'task.json'), 'utf8')).operations).filter((key) => /^direct/u.test(key)).sort();
    assert.deepEqual(ownOps, ['direct', 'direct_2', 'direct_risk', 'direct_risk2'], 'every rewrite is its own request, never an old answer');
    const ownVideos = own.filter((p) => p.route.includes('video-synthesis'));
    assert.equal(ownVideos.length, 3);
    assert.equal(ownVideos.filter((p) => /同速平移跟拍。机器从画面左侧沿一条直线匀速驶向右侧，全程只露出侧面[\s\S]*干净带/u.test(p.body.input.prompt)).length, 1, 'the still-risky shot (and only it) is filmed the safe way');
    assert.ok(ownVideos.every((p) => p.body.input.media.length === 7), 'five photos, the 定妆照 and the site photo on every venue shot');
    assert.deepEqual(ownDone.crew.fallback, [1]); assert.deepEqual(ownDone.crew.risks, []); assert.equal(ownDone.crew.venuePhoto, true);
    assert.ok(ownDone.quote.reservedCny <= ownDone.quote.budgetCny + 1e-9);
    // Review: a re-review that cannot be read never lets the rewritten plan through unchecked — the shot flagged
    // before is filmed the safe way.
    const blind = await legacyCreate({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'DZ95X 洗地机器人', sceneIds: ['factory'], imageId: front.id, pointIds: ['lift'] });
    riskCalls = 0; riskBadSecond = true;
    await service.start(blind.id); await until(blind.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(blind.id);
    const blindDone = await until(blind.id, (t) => t.status === 'completed');
    riskBadSecond = false;
    assert.equal(riskCalls, 2); assert.deepEqual(blindDone.crew.fallback, [1]); assert.deepEqual(blindDone.crew.risks, []);
    assert.equal(blindDone.crew.safeMove, 'side');
    // Review of #313: after three bad answers the retry asks again three times instead of reusing old answers.
    let alwaysBad = true;
    provider.request = ((original) => async (route, request = {}) => {
      if (alwaysBad && route === ai.DIRECTOR_ROUTE && request.method === 'POST' && !/视频质检员/u.test(request.body.messages[0].content)) {
        posts.push({ route, body: request.body }); return { choices: [{ message: { content: '不是 JSON' } }] };
      }
      return original(route, request);
    })(provider.request);
    const stubborn = await legacyCreate({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'S9 扫地机器人', sceneIds: ['community'], imageId: front.id, pointIds: ['edge'] });
    await service.start(stubborn.id); await until(stubborn.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(stubborn.id);
    const gaveUp = await until(stubborn.id, (t) => t.status === 'needs_attention');
    assert.equal(gaveUp.errorCode, 'product_video_direction_invalid');
    const directCalls = () => posts.filter((p) => isDirect(p) && /S9/u.test(p.body.messages[1].content.at(-1).text)).length;
    assert.equal(directCalls(), 3);
    alwaysBad = false;
    await service.retryShot(stubborn.id);
    await until(stubborn.id, (t) => t.directed === true);
    assert.ok(directCalls() >= 4, 'the retry really asks the director again');
    // Review of #313: a redo that fails puts the earlier take back and keeps the finished video exportable.
    const stubbornDone = await until(stubborn.id, (t) => t.status === 'completed');
    assert.equal(stubbornDone.canRedoShot, true);
    failVideo = `第${stubbornDone.plan.shots.findIndex((shot) => shot.pointId === 'edge') + 1}镜：`;
    await service.redoShot(stubborn.id, stubbornDone.plan.shots.findIndex((shot) => shot.pointId === 'edge'));
    const kept = await until(stubborn.id, (t) => t.status === 'completed' && Boolean(t.redoNote));
    assert.match(kept.redoNote, /原来的成片还在/u); assert.equal(kept.canExport, true); assert.equal(kept.canRedoShot, false);
    assert.ok(fs.existsSync(path.join(root, stubborn.id, 'final.mp4')));
    // 算力: the finished video was charged, the failed redo is free — also when the report is only made after a restart.
    const charged = () => settled.filter((item) => item.startsWith(`pv:${stubborn.id}`));
    assert.deepEqual(charged(), [`pv:${stubborn.id} succeeded`, `pv:${stubborn.id}:redo failed`]);
    openRuns = [`pv:${stubborn.id}`, `pv:${stubborn.id}:redo`, 'pv:deleted', `dh:${stubborn.id}`];
    settled.length = 0; service.resumeAfterUpdate(); openRuns = [];
    assert.deepEqual(settled, [`pv:${stubborn.id} succeeded`, `pv:${stubborn.id}:redo failed`]);
    // real-3 (客户：选的卖点一个也没拍出来、想改动作和角度、机器身后冒出黑色工作站): each shot gets a keyframe the
    // customer checks and may change before any video; the video starts from it; a shot with something extra in it
    // is made again once by itself.
    const sbBefore = posts.length;
    const sb = await real3Create({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'DZ95X 洗地机器人', sceneIds: ['factory'], imageId: front.id, pointIds: ['lift'], customPoints: ['洗拖一体'] });
    assert.equal(sb.plan.storyboard, true); assert.equal(sb.plan.keyframes, sb.plan.shots.length);
    assert.ok(sb.quote.maximumCny > quotePlan(legacyPlan(sb.plan), prices(), 0).maximumCny, 'keyframes and their redraws are in the quote');
    riskCalls = 0; await service.start(sb.id);
    await until(sb.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(sb.id);
    let board = await until(sb.id, (t) => t.status === 'awaiting_storyboard');
    const sbPosts = () => posts.slice(sbBefore), keyOrders = () => sbPosts().filter((p) => p.route.includes('/images/generations') && /视频的第一帧/u.test(p.body.prompt));
    assert.equal(board.statusLabel, '请确认分镜'); assert.equal(keyOrders().length, 3, 'one keyframe per shot');
    assert.equal(sbPosts().filter((p) => p.route.includes('video-synthesis')).length, 0, 'no video before the storyboard is confirmed');
    const liftAt = board.plan.shots.findIndex((shot) => shot.pointId === 'lift');
    assert.ok(keyOrders().every((p) => p.body.size === '9:16' && /机位：侧面跟拍/u.test(p.body.prompt)));
    assert.equal(keyOrders().filter((p) => p.body.image_urls.length === 3).length, 2, 'venue keyframes: the photo, the 定妆照 and the scene picture');
    assert.equal(keyOrders().filter((p) => p.body.image_urls.length === 2).length, 1, 'the lift shot is outside the venue');
    assert.ok(sbPosts().filter(isDirect).every((p) => /unshowable/u.test(p.body.messages[0].content) && !/让字幕说这个卖点/u.test(p.body.messages[0].content)), 'no more "let the caption say it"');
    assert.equal(board.plan.shots[liftAt].proof, '机器自己开进电梯门');
    assert.deepEqual(board.storyboard.cameras.map((c) => c.id), ['side', 'top', 'follow', 'close']); assert.equal(board.imagesReady.key_0, true);
    assert.match((await service.imageMedia(sb.id, 'key_0')).dataUrl, /^data:image\/jpeg;base64,/u);
    // A caption alone changes nothing paid; liquid in an action is refused; a new action or camera redraws that keyframe.
    board = await service.updateShot(sb.id, 0, { caption: '一遍就干净' });
    assert.equal(board.status, 'awaiting_storyboard'); assert.equal(board.plan.shots[0].caption, '一遍就干净'); assert.equal(keyOrders().length, 3);
    await assert.rejects(service.updateShot(sb.id, 0, { action: '一边喷水一边洗' }), /不要写「喷水」/u);
    await assert.rejects(service.updateShot(sb.id, 0, { camera: 'drone' }), /机位/u);
    await service.updateShot(sb.id, 0, { action: '贴着墙边慢慢开过去', camera: 'close' });
    board = await until(sb.id, (t) => t.status === 'awaiting_storyboard');
    assert.equal(keyOrders().length, 4); assert.match(keyOrders().at(-1).body.prompt, /动作：贴着墙边慢慢开过去[\s\S]*|机位：特写/u);
    assert.ok(board.plan.shots[0].edited && /【客户调整，以此为准】动作：贴着墙边慢慢开过去。机位：特写/u.test(board.plan.shots[0].prompt));
    assert.deepEqual(board.storyboard.redrawsLeft.slice(0, 1), [1]);
    await service.updateShot(sb.id, 0, { action: '沿墙边匀速开过去' }); await until(sb.id, (t) => t.status === 'awaiting_storyboard');
    await assert.rejects(service.updateShot(sb.id, 0, { action: '再换一个拍法试试' }), (e) => e.code === 'product_video_keyframe_retry_limit');
    // Confirmed: every shot starts from its keyframe and nothing else; the shot with an extra object is made again once.
    reviewExtraOnce = true;
    await service.confirmStoryboard(sb.id);
    const sbDone = await until(sb.id, (t) => t.status === 'completed');
    const sbVideos = sbPosts().filter((p) => p.route.includes('video-synthesis')).map((p) => p.body);
    assert.equal(sbVideos.length, 4, 'three shots and the automatic redo of the one with something extra');
    assert.ok(sbVideos.every((b) => b.input.media.length === 1 && b.input.media[0].type === 'first_frame' && b.parameters.ratio === 'adaptive' && b.parameters.audio === true));
    assert.ok(sbVideos.every((b) => /视频从附带的这张分镜图开始/u.test(b.input.prompt) && /一镜到底/u.test(b.input.prompt)));
    assert.deepEqual(sbDone.storyboard.autoRedone, { index: 0, issue: '第5格机器身后冒出一个黑色箱体' });
    assert.ok(fs.existsSync(path.join(root, sb.id, 'shot-0-before-redo.mp4')), 'the first take is kept');
    const sbOps = JSON.parse(fs.readFileSync(path.join(root, sb.id, 'task.json'), 'utf8')).operations;
    assert.ok(sbOps.review && sbOps.review_2, 'checked again after the redo');
    assert.equal(sbDone.canRedoShot, false, 'the one redo the quote allows was used');
    assert.ok(sbDone.quote.reservedCny <= sbDone.quote.budgetCny + 1e-9);
    await assert.rejects(service.confirmStoryboard(sb.id), (e) => e.code === 'product_video_storyboard_unavailable');
    // Review of #372: a failed automatic redo puts the first take back and the video still finishes; a camera
    // named after a built-in object property is refused; nothing counts down while the storyboard waits.
    const sb2 = await real3Create({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'DZ95X 洗地机器人', sceneIds: ['factory'], imageId: front.id, pointIds: ['lift'] });
    riskCalls = 0; await service.start(sb2.id);
    await until(sb2.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(sb2.id);
    const waitingBoard = await until(sb2.id, (t) => t.status === 'awaiting_storyboard');
    assert.equal(waitingBoard.etaSeconds, null, 'no countdown while the customer looks at the storyboard');
    await assert.rejects(service.updateShot(sb2.id, 0, { camera: 'constructor' }), /机位/u);
    reviewExtraOnce = true; failRedoArmed = true;
    await service.confirmStoryboard(sb2.id);
    const kept2 = await until(sb2.id, (t) => t.status === 'completed');
    assert.match(kept2.redoNote, /自动重拍没有成功[\s\S]*用的是第一次拍的/u); assert.equal(kept2.canExport, true);
    // The safe shot of a still-risky storyboard shot is drawn from the safe move, not the risky action.
    const safeCrew = { inventory: { sides: ['front'] }, risks: [{ index: 0, ok: false }] };
    const p3 = () => real3Plan(ai.planDirected({ ...aiBase, durationSeconds: 15, pointIds: ['lift'] }));
    const boardPlan = ai.applyDirection(p3(), ai.parseDirection(direction(p3()), p3()));
    const safeShot = require('./real-shoot-crew.cjs').applySafeShots(boardPlan, safeCrew).plan.shots[0];
    assert.equal(safeShot.camera, 'top'); assert.match(safeShot.action, /直线匀速/u); assert.match(ai.keyframePrompt(boardPlan, safeShot), /动作：沿一条直线匀速向前清洁/u);
    // Trial 2026-11-27: a selling-point shot that became the safe pass says so on its card; the plain cleaning shot does not;
    // the customer's own redraw takes the note away.
    const liftIndex = boardPlan.shots.findIndex((shot) => shot.pointId === 'lift');
    const bothSafe = require('./real-shoot-crew.cjs').applySafeShots(boardPlan, { inventory: { sides: ['front'] }, risks: boardPlan.shots.map((shot) => ({ index: shot.index, ok: false })) }).plan;
    assert.match(bothSafe.shots[liftIndex].unshowable, /稳妥的直行镜头/u);
    assert.ok(bothSafe.shots.filter((shot) => shot.filler || shot.pointId === 'clean').every((shot) => shot.unshowable === ''));
    assert.equal(ai.editShot(bothSafe, liftIndex, { camera: 'side' }).plan.shots[liftIndex].unshowable, '');
    // Long director text is cut at a clause, never mid-word.
    const fresh = p3(), wordy = JSON.parse(direction(fresh)); wordy.shots[0].action = '机器从画面左端向右匀速直行，刷盘旋转压地，刮条贴地后拖，经过3处明显油斑，污渍被一遍带走不留痕迹';
    wordy.shots[0].proof = '画面右侧清晰可见1.2m宽干净带，与左侧未清洁区形成锐利分界；油斑位置原为深褐暗沉，清洁后变为浅灰本色，划痕仍在但变淡，几乎看不出';
    const clipped = ai.parseDirection(JSON.stringify(wordy), fresh).shots[0];
    assert.equal(clipped.action, '机器从画面左端向右匀速直行，刷盘旋转压地，刮条贴地后拖，经过3处明显油斑');
    // real-4 (2026-11-27, 用户：一眼假、换个产品还适用吗): one place photo for every shot — a drawn one the customer accepts
    // or redraws — every keyframe continues that photo, and each video prompt is one physical action filmed like a phone in a hand.
    const r4Before = posts.length, r4Posts = () => posts.slice(r4Before);
    const r4 = await service.create({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'CC1 Pro 清洁机器人', sceneIds: ['office'], imageId: front.id, pointIds: ['obstacle'] });
    assert.equal(r4.plan.realScene, true); assert.equal(r4.plan.sceneStep, true);
    assert.ok(r4.quote.maximumCny > quotePlan(real3Plan(r4.plan), prices(), 0).maximumCny, 'the two scene redraws are in the quote');
    riskCalls = 0; await service.start(r4.id);
    await until(r4.id, (t) => t.status === 'awaiting_sheet'); await service.confirmSheet(r4.id);
    let r4Task = await until(r4.id, (t) => t.status === 'awaiting_scene');
    assert.equal(directorRecovered, true);
    const plates = () => r4Posts().filter((p) => p.route.includes('/images/generations') && /人眼高度用手机随手拍的真实现场照片，竖版9:16，不是效果图/u.test(p.body.prompt));
    assert.equal(r4Task.statusLabel, '请确认场景'); assert.equal(r4Task.sceneRedosLeft, 2); assert.equal(r4Task.etaSeconds, null);
    assert.equal(plates().length, 1); assert.ok(r4Posts().filter(isDirect).every((p) => /用手机随手拍下的真实作业片段/u.test(p.body.messages[0].content)));
    assert.equal(r4Posts().filter((p) => p.route.includes('/images/generations') && /视频的第一帧/u.test(p.body.prompt)).length, 0, 'no keyframe before the place is accepted');
    assert.match((await service.imageMedia(r4.id, 'plate')).dataUrl, /^data:image\/jpeg;base64,/u);
    await assert.rejects(service.confirmStoryboard(r4.id), (e) => e.code === 'product_video_storyboard_unavailable');
    await service.redoScene(r4.id);
    r4Task = await until(r4.id, (t) => t.status === 'awaiting_scene' && t.sceneRedosLeft === 1);
    assert.equal(plates().length, 2, 'the place is drawn again');
    await service.redoScene(r4.id); await until(r4.id, (t) => t.status === 'awaiting_scene' && t.sceneRedosLeft === 0);
    await assert.rejects(service.redoScene(r4.id), (e) => e.code === 'product_video_scene_retry_limit');
    await service.confirmScene(r4.id);
    r4Task = await until(r4.id, (t) => t.status === 'awaiting_storyboard');
    await assert.rejects(service.confirmScene(r4.id), (e) => e.code === 'product_video_scene_unavailable');
    assert.ok(r4Task.progress >= 40 && r4Task.progress < 60, `the pictures before filming count (was 10% at the storyboard): ${r4Task.progress}`);
    const r4Keys = r4Posts().filter((p) => p.route.includes('/images/generations') && /视频的第一帧/u.test(p.body.prompt));
    assert.equal(r4Keys.length, r4Task.plan.shots.length);
    const venueKeys = r4Keys.filter((p) => /^图1是一张真实的现场手机照片/u.test(p.body.prompt));
    assert.ok(venueKeys.length >= 1 && venueKeys.every((p) => p.body.image_urls.length === 3), 'venue keyframes: the place photo first, then the photo and the 定妆照');
    assert.ok(r4Keys.every((p) => /现场照片里的一切保持不变|手机随手拍的真实现场照片/u.test(p.body.prompt) && /机位：侧面经过/u.test(p.body.prompt)));
    assert.deepEqual(r4Task.storyboard.cameras.map((c) => [c.id, c.name]), [['toward', '迎面开来'], ['side', '侧面经过'], ['away', '背面开走'], ['close', '近处特写']]);
    await assert.rejects(service.updateShot(r4.id, 0, { camera: 'top' }), /机位/u);
    await service.updateShot(r4.id, 0, { camera: 'toward', action: '减速绕开前方纸箱后继续直行' });
    r4Task = await until(r4.id, (t) => t.status === 'awaiting_storyboard');
    assert.match(r4Posts().filter((p) => /视频的第一帧/u.test(p.body?.prompt || '')).at(-1).body.prompt, /机位：迎面开来[\s\S]*减速绕开前方纸箱/u);
    await service.confirmStoryboard(r4.id);
    await until(r4.id, (t) => t.status === 'completed');
    const r4Videos = r4Posts().filter((p) => p.route.includes('video-synthesis')).map((p) => p.body);
    // Each shot is held between its start and end pictures, both drawn from the product photos and the 定妆照.
    assert.ok(r4Videos.length >= r4Task.plan.shots.length && r4Videos.every((b) => b.input.media.map((m) => m.type).join() === 'first_frame,last_frame' && b.parameters.ratio === 'adaptive'));
    assert.ok(r4Videos.every((b) => /【首尾帧】/u.test(b.input.prompt) && /动作分解：/u.test(b.input.prompt)));
    const r4Ends = r4Posts().filter((p) => p.route.includes('/images/generations') && /动作做完时拍的结束画面/u.test(p.body.prompt));
    assert.ok(r4Ends.length >= r4Task.plan.shots.length && r4Ends.every((p) => p.body.image_urls.length === 3 && /四视角定妆图：机器转身后露出的每一面都照它们画/u.test(p.body.prompt)), 'end pictures: the start picture, the photo and the 定妆照');
    assert.equal(r4Task.plan.keyframes, r4Task.plan.shots.length * 2); assert.equal(r4Task.imagesReady[`key_${r4Task.plan.shots.length - 1}_end`], true);
    assert.match((await service.imageMedia(r4.id, 'key_0_end')).dataUrl, /^data:image\/jpeg;base64,/u);
    assert.ok(r4Videos.every((b) => /坚硬的整体/u.test(b.input.prompt) && /手机随手拍的真实视频/u.test(b.input.prompt) && !/【客户调整/u.test(b.input.prompt) && !/摄影机在机器斜后方同速跟随/u.test(b.input.prompt)),
      'the video prompt is camera + action + the rigid-machine and phone rules, not the director prose');
    assert.ok(r4Videos.some((b) => /机位：迎面开来。[\s\S]*动作：减速绕开前方纸箱后继续直行/u.test(b.input.prompt)));
    // The customer's own site photo is the place: nothing to accept.
    const r4Own = await service.create({ mode: 'product', style: 'real', durationSeconds: 15, productName: 'CC1 Pro 清洁机器人', sceneText: '公司展厅', venueImageId: site.id, imageId: front.id, pointIds: ['obstacle'] });
    assert.equal(r4Own.plan.sceneStep, false); assert.equal(r4Own.plan.realScene, true);
    assert.equal(clipped.proof, '画面右侧清晰可见1.2m宽干净带，与左侧未清洁区形成锐利分界；油斑位置原为深褐暗沉，清洁后变为浅灰本色，划痕仍在但变淡');
  } finally { await service.close(); fs.rmSync(root, { recursive: true, force: true }); }
}
run().then(() => console.log('real-shoot self-check passed: AI director (plan, checks, rewrite, flow, AI check, one shot redo), pick lists, plans and prompts, prices, time estimate, scene picture, shots a few at a time, busy service, failed shot redo, one-line subtitles'),
  (error) => { console.error(error); process.exit(1); });
