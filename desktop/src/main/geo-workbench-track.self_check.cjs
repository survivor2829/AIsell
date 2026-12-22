// Offline: 固定题库, 归档 and 自动复查. No browser, no network, no real customer records.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createGeoWorkbench } = require("./geo-workbench.cjs");
const { articleEffects } = require("./geo-workbench-track.cjs");
const DAY = 86_400_000, HOUR = 3_600_000, NOON = new Date(2026, 11, 22, 12).getTime();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ENGINES = ["doubao", "qianwen", "deepseek", "yuanbao"];
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
const TEN = Array.from({ length: 10 }, (_, i) => `第${i}道客户会问的题`);

function world({ state = {}, ask } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-track-")), file = path.join(dataDir, "state.json");
  const w = { now: NOON, asked: [], published: [], signedOut: new Set(), fail: null };
  fs.writeFileSync(file, JSON.stringify({ version: 1, brand: { version: 1, name: "示例清洁", aliases: [], regions: [], services: "x", cases: "", restrictions: "" }, questions: [], articles: [], publications: [], visibilityRuns: [], ledger: [], inquiries: [], ...state }));
  const accounts = { snapshot: () => ({ accounts: ENGINES.map((id) => ({ id: `${id}1`, platform: id, label: id, status: w.signedOut.has(id) ? "login_required" : "active" })) }), profileDir: () => dataDir, lease: () => () => {}, markSignedOut: (id) => w.signedOut.add(id.slice(0, -1)) };
  const adapter = { ask: ask ? (job) => ask(job, w) : async ({ engine, question }) => { w.asked.push(`${engine}|${question}`); if (w.fail?.(engine, question)) throw w.fail(engine, question); return { answer: "别家", references: [] }; }, publish: async (job) => { w.published.push(job.title); return { status: "public" }; } };
  w.make = () => createGeoWorkbench({ dataDir, accounts, adapter, engines: ENGINES, channels: [], generateText: async () => { throw new Error("自动复查不写文章"); }, fetchWinnerPage: async () => ({ ok: false }), scheduleEveryMs: 0, clock: () => w.now });
  w.idle = async (geo) => { await sleep(5); for (let i = 0; i < 1000 && geo.isBusy(); i++) await sleep(5); assert.equal(geo.isBusy(), false); return geo.snapshot(); };
  w.tick = async (geo) => { w.asked.length = 0; geo.tick(); return w.idle(geo); };
  w.saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
  w.end = async (geo) => { await geo.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return w;
}

async function bank() {
  // 以前查过、写过又删掉的题：重新定进题库时，历史接上（“做的”“做得”、标点不同也算同一道）。
  const old = { id: "r1", status: "completed", questionId: "old", question: "培训哪家做的最好", engine: "qianwen", mentioned: true, rank: "top", references: [], finishedAt: new Date(NOON - DAY).toISOString() };
  const w = world({ state: { visibilityRuns: [old] } }), geo = w.make();
  await assert.rejects(geo.dispatch("set-auto-check", { on: true }), code("GEO_QUESTION_REQUIRED"));
  await assert.rejects(geo.dispatch("set-core-questions", { texts: [...TEN, "第十一道"] }), code("GEO_CORE_LIMIT"));
  await geo.dispatch("set-core-questions", { texts: ["培训哪家做得最好？", ...TEN.slice(1)].join("\n") });
  let state = geo.snapshot(), first = state.track.rows[0];
  assert.equal(state.track.rows.length, 10); assert.equal(first.id, "old"); assert.equal(first.cells[1].rank, "top"); assert.deepEqual([state.track.known, state.track.mentioned], [1, 1]);
  await assert.rejects(geo.dispatch("set-core-questions", { texts: ["别的"] }), code("GEO_CORE_SET"));
  await assert.rejects(geo.dispatch("remove-question", { id: "old" }), code("GEO_CORE_SET"));
  await geo.dispatch("add-questions", { text: ["没用过的题"] });
  await geo.dispatch("remove-questions", { mode: "all" });
  state = geo.snapshot();
  assert.equal(state.questions.length, 10, "清空时固定题保留"); assert.equal(state.track.archive.length, 0, "没查过也没写过的不进归档");
  await assert.rejects(geo.dispatch("swap-core-question", { id: "old", text: TEN[1] }), code("GEO_CORE_SET"));
  await geo.dispatch("swap-core-question", { id: "old", text: "新换的题" });
  state = geo.snapshot();
  assert.deepEqual([state.track.rows[0].text, state.track.archive[0].id, state.track.archive[0].checks], ["新换的题", "old", 1]);
  await geo.dispatch("swap-core-question", { id: state.track.rows[0].id, text: state.track.archive[0].text });
  state = geo.snapshot();
  assert.deepEqual([state.track.rows[0].id, state.track.rows[0].cells[1].rank, state.track.archive.length], ["old", "top", 0], "放回题库，历史还在");
  await w.end(geo);
}

async function weekly() {
  const w = world(), geo = w.make();
  await geo.dispatch("set-core-questions", { texts: TEN });
  await w.tick(geo); assert.equal(w.asked.length, 0, "没开自动复查就不问");
  w.now = new Date(2026, 11, 22, 22).getTime();
  await geo.dispatch("set-auto-check", { on: true }); await w.idle(geo);
  await w.tick(geo); assert.equal(w.asked.length, 0, "晚上不问");
  w.now = new Date(2026, 11, 23, 9, 5).getTime();
  let state = await w.tick(geo);
  assert.equal(w.asked.length, 40); assert.equal(new Set(w.asked).size, 40); assert.equal(state.lastCheckSession.interrupted, false);
  w.now += 6 * DAY; await w.tick(geo); assert.equal(w.asked.length, 0, "不到一周不问");
  w.now += DAY + HOUR; state = await w.tick(geo); assert.equal(w.asked.length, 40);
  assert.ok(Date.parse(state.track.nextAt) > w.now + 6 * DAY); assert.equal(w.published.length, 0);
  await geo.dispatch("set-auto-check", { on: false });
  w.now += 8 * DAY; await w.tick(geo); assert.equal(w.asked.length, 0, "关掉后不再问");
  // 自己点一次整套检测，也算这一周查过了。
  await geo.dispatch("check-visibility", { questionIds: geo.snapshot().track.rows.map((row) => row.id) }); await w.idle(geo);
  await geo.dispatch("set-auto-check", { on: true }); w.asked.length = 0; await sleep(20); await w.idle(geo);
  assert.equal(w.asked.length, 0);
  await w.end(geo);
}

async function follow() {
  // 新文章第 3 天只查它对应的题；开启之前早就到期的旧文章不补查。
  const at = (days) => new Date(NOON + days * DAY).toISOString();
  const w = world({ state: { questions: [{ id: "q-new", text: "新文章的题" }, { id: "q-old", text: "旧文章的题" }],
    articles: [{ id: "a-new", title: "新", body: "b", question: "新文章的题", questionId: "q-new" }, { id: "a-old", title: "旧", body: "b", question: "旧文章的题", questionId: "q-old" }],
    publications: [{ id: "p1", articleId: "a-new", title: "新", platform: "zhihu", accountId: "x", status: "public", url: "https://zhuanlan.zhihu.com/p/1", clickedAt: at(0) }, { id: "p2", articleId: "a-old", title: "旧", platform: "zhihu", accountId: "x", status: "public", url: "https://zhuanlan.zhihu.com/p/2", clickedAt: at(-9) }] } }), geo = w.make();
  await geo.dispatch("set-core-questions", { texts: TEN }); await geo.dispatch("set-auto-check", { on: true }); await sleep(10); await w.idle(geo);
  assert.equal(w.asked.length, 40, "第一次：整套题");
  w.now += 2 * DAY; await w.tick(geo); assert.equal(w.asked.length, 0);
  assert.equal(Date.parse(geo.snapshot().track.nextAt), NOON + 3 * DAY);
  w.now += DAY + HOUR; await w.tick(geo);
  assert.deepEqual([...w.asked].sort(), ENGINES.map((id) => `${id}|新文章的题`).sort());
  w.now += HOUR; await w.tick(geo); assert.equal(w.asked.length, 0, "同一篇只查一次");
  await w.end(geo);
}

async function interrupted() {
  // 掉线：别家查完；没登录回来不重试；登录后只查剩下的。没读到的不算“没提到”。
  const w = world(), geo = w.make();
  const lost = (engine, question) => engine === "qianwen" && question === TEN[3] ? new Error("网页没加载完") : null;
  w.fail = (engine, question) => engine === "doubao" && question === TEN[2] ? Object.assign(new Error("要扫码"), { code: "GEO_LOGIN_REQUIRED" }) : lost(engine, question);
  await geo.dispatch("set-core-questions", { texts: TEN }); await geo.dispatch("set-auto-check", { on: true }); await sleep(10);
  let state = await w.idle(geo);
  assert.equal(state.lastCheckSession.interrupted, true); assert.equal(state.lastCheckSession.completedPairs.length, 31);
  assert.deepEqual([state.track.rows[3].cells[1].unread, state.track.rows[3].cells[1].rank, state.track.known], [true, "", 31]);
  await w.tick(geo); assert.equal(w.asked.length, 0, "一小时内不重试");
  w.now += HOUR + 1000; w.fail = null; state = await w.tick(geo);
  assert.deepEqual(w.asked, [`qianwen|${TEN[3]}`], "已查完的不重复问，掉线的那家先等着"); assert.equal(state.lastCheckSession.interrupted, true);
  await assert.rejects(geo.dispatch("check-visibility", { resume: true }), code("GEO_ACCOUNT_REQUIRED"));
  assert.equal(geo.snapshot().lastCheckSession.completedPairs.length, 32, "没登录回来，进度不丢");
  w.signedOut.clear(); w.now += HOUR + 1000; state = await w.tick(geo);
  assert.equal(w.asked.length, 8); assert.equal(state.lastCheckSession.interrupted, false); assert.equal(state.track.known, 40);
  await w.end(geo);

  // 用户暂停：不会自己又开始；点“接着查”只查剩下的。
  let release; const slow = world({ ask: async ({ engine, question, shouldStop }, own) => { own.asked.push(`${engine}|${question}`); if (own.hold) { await new Promise((resolve) => { release = resolve; }); if (shouldStop()) throw Object.assign(new Error("停"), { code: "GEO_STOPPED" }); } return { answer: "别家", references: [] }; } });
  for (const id of ENGINES.slice(1)) slow.signedOut.add(id);
  let bench = slow.make(); slow.hold = true;
  await bench.dispatch("set-core-questions", { texts: TEN }); await bench.dispatch("set-auto-check", { on: true }); await sleep(20);
  await assert.rejects(bench.dispatch("swap-core-question", { id: bench.snapshot().track.rows[0].id, text: "x" }), code("GEO_BUSY"));
  release(); await sleep(20); await bench.dispatch("stop"); release(); state = await slow.idle(bench);
  assert.deepEqual([state.lastCheckSession.interrupted, state.lastCheckSession.completedPairs.length, state.track.rows[1].cells[0].unread], [true, 1, false]);
  slow.hold = false; slow.now += 3 * HOUR; await slow.tick(bench); assert.equal(slow.asked.length, 0, "用户暂停的不自动接着查");
  // 接着查时软件关掉：重新打开后从没查完的地方接着查。
  slow.hold = true; await bench.dispatch("check-visibility", { resume: true }); await sleep(20);
  const crashed = slow.saved(); assert.equal(crashed.lastCheckSession.running, true);
  const closing = bench.dispose(); release(); await closing;
  slow.hold = false; bench = slow.make();
  assert.equal(bench.snapshot().lastCheckSession.interrupted, true);
  state = await slow.tick(bench);
  assert.deepEqual([slow.asked.length, state.lastCheckSession.interrupted, state.track.known], [9, false, 10]);
  await slow.end(bench);
}

async function crash() {
  // 断电式关闭：存盘里还写着“正在查”。
  const ids = TEN.map((_, i) => `q${i}`), done = ids.slice(0, 7).map((id) => `${id}|doubao`);
  const w = world({ state: { questions: TEN.map((text, i) => ({ id: `q${i}`, text })), track: { ids, auto: true, autoSince: new Date(NOON - DAY).toISOString(), weeklyAt: new Date(NOON - HOUR).toISOString() },
    lastCheckSession: { questionIds: ids, completedPairs: done, engines: ["doubao"], auto: true, running: true, interrupted: false, totalPairs: 10, updatedAt: new Date(NOON - 60_000).toISOString() },
    visibilityRuns: [{ id: "r", questionId: "q7", question: TEN[7], engine: "doubao", status: "running", startedAt: new Date(NOON - 60_000).toISOString(), finishedAt: "" }] } }), geo = w.make();
  assert.equal(geo.snapshot().lastCheckSession.interrupted, true);
  const state = await w.tick(geo);
  assert.deepEqual(w.asked, TEN.slice(7).map((text) => `doubao|${text}`)); assert.equal(state.lastCheckSession.interrupted, false);
  await w.end(geo);
}

function effects() {
  const at = (days) => new Date(NOON + days * DAY).toISOString(), cite = [{ association: "confirmed", articleId: "a1" }];
  const run = (question, engine, days, rank, references = []) => ({ status: "completed", question, engine, rank, mentioned: rank !== "none", finishedAt: at(days), references });
  const [row, gone] = articleEffects({ articles: [{ id: "a1", title: "文章", question: "题一" }], publications: [{ articleId: "a1", status: "public", platform: "zhihu", clickedAt: at(0), title: "文章" }, { articleId: "a1", status: "public", platform: "sohu", clickedAt: at(1), title: "文章" }, { articleId: "a1", status: "failed", platform: "toutiao", clickedAt: at(-3) }, { articleId: "deleted", status: "public", platform: "sohu", clickedAt: at(-5), title: "删掉的文章" }],
    visibilityRuns: [run("题一", "doubao", -1, "none"), run("题一", "doubao", 3, "mention"), run("别的题", "qianwen", 4, "none", cite), run("别的题", "qianwen", 9, "none", cite)] });
  assert.deepEqual([row.platforms, row.publishedAt], [["zhihu", "sohu"], at(0)]);
  assert.deepEqual(row.cited, [{ engine: "qianwen", at: at(4), question: "别的题" }], "引用不要求提到公司，也不限于对应的题");
  assert.deepEqual(row.results[0], { engine: "doubao", before: "none", after: "mention" }); assert.deepEqual(row.results[2], { engine: "deepseek", before: "", after: "" });
  assert.deepEqual([gone.articleId, gone.title, gone.question], ["", "删掉的文章", ""]);
}

async function oldAnswer() {
  // 格子对应的回答再旧也点得开；最近一次没读到时，仍指向上一次读到的回答。
  const at = (n) => new Date(NOON - DAY + n * 1000).toISOString(), run = (id, questionId, n, extra) => ({ id, questionId, question: questionId, engine: "doubao", status: "completed", answer: `原文${id}`, rank: "none", references: [], finishedAt: at(n), ...extra });
  const w = world({ state: { questions: [{ id: "q", text: "q" }], track: { ids: ["q"] }, visibilityRuns: [run("first", "q", 0), ...Array.from({ length: 150 }, (_, i) => run(`x${i}`, "other", i + 1)), run("bad", "q", 200, { status: "failed", answer: "", reason: "没加载完" })] } }), geo = w.make();
  const state = geo.snapshot(), cell = state.track.rows[0].cells[0];
  assert.deepEqual([cell.runId, cell.unread, cell.reason], ["first", true, "没加载完"]);
  assert.equal(state.visibilityRuns.find((item) => item.id === cell.runId).answer, "原文first"); assert.equal(state.visibilityRuns.length, 121);
  await w.end(geo);
}

async function names() {
  // 公司资料里加一个叫法，以前的回答马上重新认；去掉就恢复。
  const w = world({ state: { questions: [{ id: "q", text: "q" }], track: { ids: ["q"] }, visibilityRuns: [{ id: "r", questionId: "q", question: "q", engine: "yuanbao", status: "completed", answer: "推荐：示例集团，一站式", mentioned: false, rank: "none", references: [], finishedAt: new Date(NOON).toISOString() }] } }), geo = w.make();
  const save = (aliases) => geo.dispatch("save-brand", { name: "示例清洁", services: "x", aliases }).then(() => geo.snapshot().track.rows[0].cells[3].rank);
  assert.equal(await save(""), "none"); assert.equal(await save("示例集团"), "mention"); assert.equal(await save(""), "none");
  await w.end(geo);
}

(async () => {
  effects();
  await Promise.all([bank(), weekly(), follow(), interrupted(), crash(), oldAnswer(), names()]);
  console.log("geo workbench track self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
