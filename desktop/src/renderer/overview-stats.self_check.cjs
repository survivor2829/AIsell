const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

function loadTs(name) {
  const filename = path.join(__dirname, name);
  const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, strict: true },
    fileName: filename
  }).outputText;
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(__dirname);
  compiled._compile(output, filename);
  return compiled.exports;
}

const { overviewStats, weekCount, gain, taskRuns, runDone } = loadTs("overview-stats.ts");
// Local noon, so "today" is the same day whatever the computer's time zone.
const now = new Date(2026, 9, 29, 12).getTime();
const ago = (days) => new Date(now - days * 86_400_000).toISOString();

// 主页数字：近 7 天对比再往前 7 天；读不出日期、未来日期、14 天以前的都不算。
assert.deepEqual(weekCount([{ createdAt: ago(1) }, { createdAt: ago(6.9) }, { createdAt: ago(8) }, { createdAt: ago(20) }, { createdAt: "坏日期" }, { createdAt: ago(-1) }], ["createdAt"], now), { now: 2, before: 1 });

const stats = overviewStats({
  // 成片：已不在本机的不算。
  finished: [{ createdAt: ago(1), available: true }, { createdAt: ago(2), available: false }, { createdAt: ago(9) }],
  // 线索：关键词获客按 createdAt，地图获客按 collectedAt，两边相加。
  acquisitionLeads: [{ createdAt: ago(1) }, { createdAt: ago(3) }],
  mapLeads: [{ collectedAt: ago(2) }, { collectedAt: ago(10) }],
  // 微信触达：只算触达任务，只计已核实发送数。
  workflowTasks: [{ type: "touch", completedAt: ago(1), sent_verified_count: 30 }, { type: "touch", lastCompletedDate: ago(2), progress: { done: 12, total: 20 } },
    { type: "publish", completedAt: ago(1), progress: { done: 5, verifiedSent: 5 } }, { type: "touch", completedAt: ago(8), sent_verified_count: 9 }],
  // 今天发出：只算今天发布成功的，平台去重。
  publishJobs: [{ status: "published", finishedAt: ago(0.1), platform: "douyin" }, { status: "published", finishedAt: ago(0.2), platform: "douyin" },
    { status: "published", updatedAt: ago(0.05), platform: "channels" }, { status: "failed", finishedAt: ago(0.1), platform: "kuaishou" }, { status: "published", finishedAt: ago(1.5), platform: "kuaishou" }],
  materials: 240, tutorials: null,
  detailSaves: [{ at: ago(1) }, { at: ago(2) }, { at: ago(12) }]
}, now);
assert.deepEqual(stats.details, { now: 2, before: 1 }, "产品详情图按保存的张数算");
assert.deepEqual(stats.finished, { now: 1, before: 1 });
assert.deepEqual(stats.leads, { now: 3, before: 1 });
assert.deepEqual(stats.reached, { now: 30, before: 9 });
// 用户 2026-10-29：每天重复的触达任务每跑一次都要算上，不只算最近一次。
const daily = overviewStats({ workflowTasks: [{ type: "touch", completedAt: ago(0.5), progress: { done: 20, verifiedSent: 20 },
  runs: [{ completedAt: ago(0.5), done: 20, verifiedSent: 20 }, { completedAt: ago(1.5), done: 18, verifiedSent: 18 }, { completedAt: ago(2.5), done: 25, verifiedSent: 25 }, { completedAt: ago(9), done: 30, verifiedSent: 30 }] }] }, now);
assert.deepEqual(daily.reached, { now: 63, before: 30 });
// 用户 2026-11-19：触达了多少就实时算多少，任务没结束（进行中、暂停、需要处理、已取消）也算已经发出去的人。
const live = overviewStats({ workflowTasks: [
  { type: "touch", status: "running", startedAt: ago(0.1), occurrenceDate: "2026-10-29", progress: { done: 7, verifiedSent: 7, total: 50 } },
  { type: "touch", status: "needs_attention", startedAt: ago(0.2), progress: { done: 4, verifiedSent: 4, total: 9 } },
  { type: "touch", status: "cancelled", startedAt: ago(3), progress: { done: 2, verifiedSent: 2, total: 9 } },
  { type: "touch", status: "pending", startedAt: ago(0.3), progress: { done: 0, verifiedSent: 0, total: 9 } },
  // 每天重复：昨天的已记在 runs，今天这一轮还没跑完。
  { type: "touch", status: "paused", repeat: "daily", startedAt: ago(0.4), occurrenceDate: "2026-10-29", progress: { done: 3, verifiedSent: 3, total: 10 },
    runs: [{ occurrence: "2026-10-28", completedAt: ago(1), done: 10, verifiedSent: 10 }] },
  // 完成后重排跳过的人：这一轮已在 runs 里，不重复算。
  { type: "touch", status: "pending", startedAt: ago(0.5), occurrenceDate: "2026-10-29", progress: { done: 6, verifiedSent: 6, total: 8 },
    runs: [{ occurrence: "2026-10-29", completedAt: ago(0.45), done: 6, verifiedSent: 6 }] },
  { type: "touch", status: "completed", completedAt: ago(0.6), progress: { done: 5, verifiedSent: 5, total: 5 } },
  { type: "publish", status: "running", startedAt: ago(0.1), progress: { done: 1, verifiedSent: 1, total: 1 } }
] }, now);
assert.deepEqual(live.reached, { now: 7 + 4 + 2 + 3 + 10 + 6 + 5, before: 0 });
assert.deepEqual(taskRuns([{ type: "touch", status: "running", startedAt: ago(0.1), progress: { done: 7, verifiedSent: 7 } }], "touch").map(runDone), [7]);
// Review of #313: an older daily task with only yesterday's completion still counts today's live sends.
assert.deepEqual(taskRuns([{ type: "touch", status: "running", repeat: "daily", occurrenceDate: "2026-10-29", lastCompletedDate: "2026-10-28", startedAt: ago(0.1), progress: { done: 20, verifiedSent: 20 } }], "touch").map(runDone), [20]);
assert.equal(stats.publishedToday, 3); assert.equal(stats.platformsToday, 2);
assert.equal(stats.materials, 240); assert.equal(stats.tutorials, null, "教程目录还没取到时不显示数字");
assert.equal(gain(stats.reached), 21); assert.equal(gain({ now: 1, before: 4 }), 0, "比上周少时不显示");
// 什么都没有时全是 0，不报错。
assert.deepEqual(overviewStats({}, now).finished, { now: 0, before: 0 });
console.log("overview stats self-check passed");

// 主页「今日产出」和「本周战报」：按自然日分到 7 格（含详情图和发出），最后一格是今天；未来的、7 天以前的不算。
{
  const { dailyActivity, todayHighlights, todayActiveCount, weeklyReport } = loadTs("overview-stats.ts");
  const days = dailyActivity({
    finished: [{ createdAt: ago(0.1) }, { createdAt: ago(1) }, { createdAt: ago(1), available: false }, { createdAt: ago(9) }, { createdAt: ago(-1) }],
    detailSaves: [{ at: ago(0.2) }, { at: ago(0.2) }, { at: ago(2) }],
    publishJobs: [{ status: "published", finishedAt: ago(0.1), platform: "douyin" }, { status: "failed", finishedAt: ago(0.1), platform: "kuaishou" }],
    acquisitionLeads: [{ createdAt: ago(0.2) }, { createdAt: ago(6.4) }], mapLeads: [{ collectedAt: ago(3) }],
    workflowTasks: [{ type: "touch", status: "completed", runs: [{ completedAt: ago(0.3), done: 5, verifiedSent: 5 }, { completedAt: ago(2), done: 3, verifiedSent: 3 }] }]
  }, now);
  assert.equal(days.length, 7);
  assert.deepEqual(days[6], { finished: 1, details: 2, reached: 5, published: 1, leads: 1 }, "今天含全部 5 类真实产出");
  assert.deepEqual(days[5], { finished: 1, details: 0, reached: 0, published: 0, leads: 0 }, "昨天，下架的成片不算");
  assert.equal(days[4].reached, 3); assert.equal(days[4].details, 1);
  assert.equal(days[3].leads, 1); assert.equal(days[0].leads, 1, "6 天前还在 7 天里");
  assert.equal(days.reduce((sum, day) => sum + day.finished, 0), 2, "9 天前和明天的不算");

  // 今日产出只展示非 0 项、按数量从大到小取前 3；无产出时返回空列表。
  assert.deepEqual(todayHighlights(undefined), []);
  assert.deepEqual(todayHighlights({ finished: 0, details: 0, reached: 0, published: 0, leads: 0 }), []);
  assert.deepEqual(todayHighlights({ finished: 2, details: 12, reached: 0, published: 0, leads: 0 }), [
    { key: "details", value: 12 },
    { key: "finished", value: 2 }
  ]);
  assert.equal(todayActiveCount(days[6]), 5);
  assert.deepEqual(todayHighlights(days[6], 3), [
    { key: "reached", value: 5 },
    { key: "details", value: 2 },
    { key: "finished", value: 1 }
  ]);

  // 本周战报：统计近 7 天真实活跃天数与各分类产出（不含 0 项），含上周增量。
  assert.deepEqual(weeklyReport(stats, days, 4), {
    activeDays: 5,
    items: [
      { key: "reached", value: 30, gain: 21 },
      { key: "published", value: 4, gain: 4 },
      { key: "leads", value: 3, gain: 2 },
      { key: "details", value: 2, gain: 1 }
    ]
  });
  assert.deepEqual(weeklyReport(overviewStats({}, now), dailyActivity({}, now)), { activeDays: 0, items: [] });
}

assert.deepEqual(overviewStats({ workflowTasks: [
  { type: "touch", status: "running", startedAt: ago(0.1), progress: { done: 33, verifiedSent: 0 } },
  { type: "touch", status: "running", startedAt: ago(0.1), progress: { done: 0, verifiedSent: 3 } },
  { type: "touch", status: "completed", runs: [{ completedAt: ago(1), done: 33, verifiedSent: 2 }] }
] }, now).reached, { now: 5, before: 0 });

const splitDays = loadTs("overview-stats.ts").dailyActivity({ workflowTasks: [{
  type: "touch", status: "running", occurrenceDate: "2026-10-29", startedAt: ago(1),
  progress: { done: 7, verifiedSent: 3, verifiedDays: { "2026-10-28": 1, "2026-10-29": 2 } },
  runs: [{ occurrence: "2026-10-29", completedAt: ago(0.2), verifiedSent: 1 }]
}] }, now);
assert.equal(splitDays[5].reached, 1);
assert.equal(splitDays[6].reached, 2);
