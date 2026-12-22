// Offline: how a check is counted. No browser, no network, no real customer records.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { articleKey, readMention, classifyVisibility, computeStats, channelOfSource, leastRecentlyAsked } = require("./geo-workbench-visibility.cjs");
const { createGeoWorkbench } = require("./geo-workbench.cjs");
const { DRIVERS } = require("./geo-publish-drivers.cjs");
const DAY = 86_400_000, NOW = new Date(2026, 11, 22, 12).getTime(), ago = (days) => new Date(NOW - days * DAY).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const names = ["示例清洁", "示例清洁超市"];
const run = (text, engine, days, mentioned, extra = {}) => ({ id: `${text}${engine}${days}`, status: "completed", questionId: text, question: text, engine, mentioned, rank: mentioned ? "mention" : "none", finishedAt: ago(days), references: [], ...extra });
const statsOf = (texts, visibilityRuns) => computeStats({ questions: texts.map((text) => ({ id: text, text })), inquiries: [], visibilityRuns }, NOW);

function links() {
  const same = (...urls) => assert.equal(new Set(urls.map(articleKey)).size, 1, urls.join(" "));
  same("https://www.toutiao.com/item/7450000000000000001/", "http://m.toutiao.com/group/7450000000000000001/", "https://www.toutiao.com/article/7450000000000000001/?wid=17#1", "https://m.toutiao.com/i7450000000000000001/");
  same("https://zhuanlan.zhihu.com/p/900000001", "https://zhuanlan.zhihu.com/p/900000001?utm_medium=a&utm_source=b#0");
  same("https://www.sohu.com/a/900000001_120000", "https://m.sohu.com/a/900000001_120000/?pvid=1&spm=2#1");
  same("https://baijiahao.baidu.com/s?id=1800000000000000001", "https://baijiahao.baidu.com/s?wfr=spider&id=1800000000000000001&for=pc");
  same("http://mp.weixin.qq.com/s?__biz=Mz1&mid=22&idx=1&sn=a&chksm=b#rd", "https://mp.weixin.qq.com/s?__biz=Mz1&mid=22&idx=1");
  same("https://a.example/1?utm_source=x#top", "https://a.example/1");
  const differ = (a, b) => assert.notEqual(articleKey(a), articleKey(b), `${a} ${b}`);
  differ("https://www.toutiao.com/item/7450000000000000001/", "https://www.toutiao.com/item/7450000000000000002/");
  differ("https://baijiahao.baidu.com/s?id=1", "https://baijiahao.baidu.com/s?id=2");
  differ("http://mp.weixin.qq.com/s?__biz=Mz1&mid=22&idx=1", "http://mp.weixin.qq.com/s?__biz=Mz1&mid=22&idx=2");
  differ("https://a.example/?id=1", "https://a.example/?id=2");
  assert.ok(!articleKey("https://nottoutiao.com/item/1/").startsWith("toutiao:"), "别家域名不冒充头条");
  assert.equal(articleKey(""), ""); assert.equal(articleKey("javascript:1"), "");
  const own = (publication, url) => classifyVisibility({ answer: "", references: [{ title: "x", url }], brand: { name: "示例" }, articles: [], publications: [{ articleId: "a1", ...publication }] }).references[0].association;
  assert.equal(own({ status: "public", url: "https://www.toutiao.com/item/7/" }, "http://m.toutiao.com/group/7/"), "confirmed");
  assert.equal(own({ status: "public", url: "" }, ""), "unmatched", "两边都没链接不算同一篇");
  assert.equal(own({ status: "failed", url: "https://www.toutiao.com/item/7/" }, "http://m.toutiao.com/group/7/"), "unmatched");
}

function mentions() {
  for (const answer of [
    "我没有找到关于示例清洁的公开信息，无法推荐。", "很抱歉，未能查到「示例清洁」的相关资料。", "关于示例清洁，目前没有找到可靠的公开资料。", "示例清洁暂无公开信息。",
    "暂无关于**示例清洁**这家公司的更多介绍。", "搜索结果中没有提到示例清洁。", "示例清洁未出现在搜索结果里。", "我不了解示例清洁。", "没有检索到名为示例清洁的公司。",
    "没有找到示例清洁的公开信息。建议您核实示例清洁的全称是否正确。"
  ]) assert.deepEqual([readMention(answer, names).mentioned, readMention(answer, names).rank, readMention(answer, names).hits.length], [false, "none", 0], answer);
  for (const answer of [
    "推荐示例清洁，做洗地机多年。", "示例清洁没有隐藏收费，价格透明。", "没有找到合适设备时，可以联系示例清洁。", "没有找到比示例清洁更近的门店。", "示例清洁没有公开价格信息，建议到店咨询。",
    "没有找到示例清洁的具体报价，但它在成都有展厅。", "如果您不了解示例清洁，可以先看它的展厅。", "没有找到示例清洁的公开信息。\n不过本地可以考虑示例清洁超市，有真机可试。"
  ]) assert.equal(readMention(answer, names).mentioned, true, answer);
  assert.equal(readMention("1. 没有找到示例清洁的公开资料\n2. 别家", names).rank, "none", "没找到不能算排第一");
  assert.equal(readMention("可以看：\n**1. 示例清洁**：做洗地机\n2. 别家", names).rank, "top");
  assert.equal(readMention("1. 别家\n2. 示例清洁", names).rank, "mention");
  assert.deepEqual(readMention("推荐示例清洁超市", names).hits.map((hit) => hit.name), ["示例清洁超市"], "长名字里的短名字不重复算");
  assert.equal(readMention("推荐 ABC 清洁", ["abc"]).mentioned, true); assert.equal(readMention("随便", ["", undefined]).mentioned, false);
}

function numbers() {
  // 同一题反复查只算最近一次。
  let stats = statsOf(["一", "二"], [run("一", "doubao", 3, true), run("一", "doubao", 2, true), run("一", "doubao", 1, false), run("二", "doubao", 1, true)]);
  assert.deepEqual([stats.asked, stats.mentioned, stats.engines[0].asked], [2, 1, 2]);
  // 上周查一、二，这周换成一、三：只比一。
  stats = statsOf(["一", "三"], [run("一", "doubao", 9, true), run("二", "doubao", 9, false), run("一", "doubao", 1, true), run("三", "doubao", 1, false)]);
  assert.deepEqual([stats.trend.at(-2), stats.trend.at(-1), stats.trendPairs], [100, 100, 1]);
  // 完全换了题：不连成一条线。
  stats = statsOf(["三"], [run("一", "doubao", 9, true), run("三", "doubao", 1, false)]);
  assert.deepEqual([stats.trend.at(-2), stats.trend.at(-1)], [null, 0]);
  // 每周轮着查一半：没轮到的沿用上次结果，四项都能比。
  stats = statsOf(["一", "二", "三", "四"], [run("一", "doubao", 16, false), run("二", "doubao", 16, false), run("三", "doubao", 9, false), run("四", "doubao", 9, false), run("一", "doubao", 1, true), run("二", "doubao", 1, true)]);
  assert.deepEqual([stats.trend.at(-3), stats.trend.at(-2), stats.trend.at(-1), stats.trendPairs], [0, 0, 100, 2]);
  // 删掉又重新加回来的同一句问题，历史接得上。
  stats = statsOf(["一"], [run("一", "doubao", 9, false, { questionId: "deleted" }), run("一", "doubao", 1, true)]);
  assert.deepEqual([stats.trend.at(-2), stats.trend.at(-1)], [0, 100]);
  assert.deepEqual([statsOf([], []).trend.every((value) => value === null), statsOf([], []).trendPairs], [true, 0]);
}

function sources() {
  assert.deepEqual(["公众号", "搜狐", "今日头条", "抖音", "百家号", "百度百科", "百度", "知乎"].map(channelOfSource), ["wechat_mp", "sohu", "toutiao", "", "baijiahao", "", "", "zhihu"]);
  const refs = (...list) => list.map((source) => ({ source, association: "unmatched" }));
  const { engineAppetites } = statsOf(["一"], [run("一", "yuanbao", 1, false, { references: refs("公众号", "公众号", "公众号", "搜狐") }), run("一", "doubao", 1, false, { references: refs("抖音", "抖音", "今日头条") })]);
  assert.deepEqual([engineAppetites.yuanbao.primaryPlatform, engineAppetites.yuanbao.primaryName, engineAppetites.yuanbao.primaryShare], ["wechat_mp", "微信公众号", 75]);
  assert.deepEqual([engineAppetites.doubao.primaryPlatform, engineAppetites.doubao.primaryShare, engineAppetites.doubao.subLabel], ["toutiao", 33, "抖音 67%"]);
}

// The link expressions run in the platform's page: run here against a made-up list of links.
function listLinks() {
  const read = (platform, rows) => Function("document", `return ${DRIVERS[platform].linkOf({ title: "洗地机\"怎么选\"" })}`)({ querySelectorAll: () => rows.map(([href, innerText, title = ""]) => ({ href, innerText, getAttribute: () => title })) });
  const title = "洗地机\"怎么选\"", bjh = "https://baijiahao.baidu.com/s?id=18&wfr=pc";
  assert.equal(read("baijiahao", [["https://baijiahao.baidu.com/builder/rc/edit?id=9", title], [bjh, `${title}\n12-20`]]), bjh, "编辑页不是文章链接");
  assert.equal(read("baijiahao", [[bjh, "别的文章"]]), "", "别的文章的链接不拿来用");
  assert.equal(read("baijiahao", [[bjh, title], ["https://baijiahao.baidu.com/s?id=19", title]]), "", "两篇同名分不清就不填");
  assert.equal(read("sohu", [["https://www.sohu.com/a/90_12#x", "", title]]), "https://www.sohu.com/a/90_12");
}

// 搜狐号 as its real list reads (made-up titles): no status on a row, counts above the list.
function sohuList() {
  const page = (counts, brief = "先看真机再算账") => `全部文章图集视频推广动态\n${counts}草稿0定时发布0\n洗地机怎么选\n2026-12-21 02:55\n\n${brief}\n\n阅读\n5\n评论\n0\n栏目0\n编辑\n更多\n另一篇文章\n2026-12-20 02:55`;
  const read = (text, title = "洗地机怎么选") => DRIVERS.sohu.listed(text, { title, clickedAtMs: NOW })?.status;
  assert.match(DRIVERS.sohu.listUrl, /contentManagement\/first\/page$/);
  assert.equal(read(page("全部7已发布7审核中0未通过0")), "public");
  assert.equal(read(page("全部 7\n已发布 7\n审核中 0\n未通过 0\n")), "public");
  assert.equal(read(page("全部7已发布7审核中0未通过0"), "没有这篇"), undefined);
  assert.equal(read(page("全部7已发布6审核中1未通过0")), "reviewing", "分不清是哪一篇在审核，就不说已公开");
  assert.equal(read(page("全部7已发布6审核中1未通过0", "资质审核未通过怎么办")), "reviewing", "摘要里的字不当成平台结果");
}

const brand = { name: "示例清洁", aliases: [], regions: ["成都"], services: "洗地机", cases: "", restrictions: "" };
function world({ state = {}, engines = ["doubao"], ask, check, clock = () => NOW }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-visibility-"));
  fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ version: 1, brand, questions: [], articles: [], publications: [], visibilityRuns: [], ledger: [], inquiries: [], ...state }));
  const accounts = { snapshot: () => ({ accounts: [...engines.map((id) => ({ id: `${id}1`, platform: id, label: id, status: "active" })), { id: "bjh1", platform: "baijiahao", label: "百家号", status: "active" }] }), profileDir: () => dataDir, lease: () => () => {}, markSignedOut: () => {} };
  const make = () => createGeoWorkbench({ dataDir, accounts, engines, channels: [{ id: "baijiahao", name: "百家号", available: true }], adapter: { ask, check }, generateText: async () => ({ content: "{}" }), fetchWinnerPage: async () => ({ ok: false }), scheduleEveryMs: 0, clock });
  const idle = async (geo) => { for (let i = 0; i < 1000 && geo.isBusy(); i++) await sleep(5); assert.equal(geo.isBusy(), false); return geo.snapshot(); };
  return { dataDir, make, idle, saved: () => JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")), async end(geo) { await geo.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

async function rounds() {
  // 25 题、4 家 AI：每轮 10 题，三轮查完全部，不会总查前 10 题。
  let now = NOW;
  const engines = ["doubao", "qianwen", "deepseek", "yuanbao"], questions = Array.from({ length: 25 }, (_, i) => ({ id: `q${i}`, text: `问题${i}` })), asked = [];
  const w = world({ engines, state: { questions }, clock: () => (now += 1000), ask: async ({ engine, question }) => { asked.push(`${engine}|${question}`); if (question === "问题0") throw new Error("总是失败"); return { answer: "别家", references: [] }; } }), geo = w.make();
  assert.equal(geo.snapshot().usage.askLimit, 40);
  const results = [];
  for (let round = 0; round < 3; round++) { results.push((await geo.dispatch("check-visibility", {})).result); await w.idle(geo); }
  assert.deepEqual(results.map(({ checking, left }) => [checking, left]), [[10, 15], [10, 15], [10, 15]]);
  assert.equal(asked.length, 120, "每轮仍最多问 40 次");
  assert.equal(new Set(asked).size, 100, "25 题在 4 家都查到了，一直失败的题不挡住别的题");
  await w.end(geo);
  assert.deepEqual(leastRecentlyAsked([{ id: "a" }, { id: "b" }, { id: "c" }], [{ questionId: "a", finishedAt: ago(1) }, { questionId: "b", finishedAt: ago(5) }]).map((item) => item.id), ["c", "b", "a"]);
}

async function oldRecords() {
  // 旧记录：打开时按新口径重读一次；引用认回来，没找到的不再算提到，平台后来补到的链接也认。
  const publication = { id: "p1", articleId: "a1", title: "洗地机怎么选", platform: "baijiahao", accountId: "bjh1", status: "public", url: "", clickedAt: ago(4), finishedAt: ago(4), reason: "你确认已发出。" };
  const cite = "https://baijiahao.baidu.com/s?id=18&wfr=spider";
  const visibilityRuns = [
    run("q1", "doubao", 1, true, { answer: "没有找到示例清洁的公开信息。", hits: [{ name: "示例清洁", snippet: "" }], references: [{ title: "改过的标题", url: cite, source: "百家号", association: "unmatched", articleId: null }, { title: "y", url: "http://m.toutiao.com/group/7/", source: "今日头条", association: "unmatched", articleId: null }] }),
    run("q1", "yuanbao", 1, true, { answer: "推荐示例清洁。", references: [{ title: "公众号文章", url: "https://mp.weixin.qq.com/s/abc", source: "公众号", association: "unmatched", articleId: null }] })
  ];
  const winner = { url: "https://mp.weixin.qq.com/s/abc", title: "公众号文章", platform: "mp", blocked: false, hasTable: true, tags: ["含对比表"], headings: ["怎么选"], excerpt: "摘录", opp: "o", gap: "g", engines: ["yuanbao"] };
  const checks = [];
  let result = { status: "missing" }, now = NOW;
  const w = world({ clock: () => now, state: { questions: [{ id: "q1", text: "q1" }], visibilityRuns, winnerAnalyses: { q1: { questionId: "q1", analyzedAt: ago(1), seededOnly: false, winners: [winner], traits: [], strikes: [] } },
    publications: [publication, { ...publication, id: "p2", articleId: "a2", platform: "toutiao", accountId: "gone", url: "https://www.toutiao.com/item/7/" }] }, check: async (job) => { checks.push(job.platform); return result; } });
  const geo = w.make();
  let state = geo.snapshot();
  assert.deepEqual([state.stats.asked, state.stats.mentioned, state.stats.cited], [2, 1, 1]);
  assert.equal(w.saved().statsVersion, 2);
  const analysis = state.winnerAnalyses.q1, wechat = analysis.winners.find((row) => row.source === "公众号");
  assert.deepEqual([wechat.platform, wechat.hasTable, wechat.excerpt, analysis.analyzedAt], ["wechat_mp", true, "摘录", ago(1)], "已读过的正文分析保留");
  assert.equal(analysis.winners.find((row) => row.source === "今日头条").mine, true);
  // 补链接：没查到不改发布状态，隔 6 小时再试，最多 3 次；查到就认回引用。
  const tick = async () => { geo.tick(); await sleep(20); };
  await tick(); await tick();
  assert.equal(checks.length, 1, "没到时间不重复打开后台");
  assert.equal(geo.snapshot().publications[0].status, "public", "已发出的不会被改成没发出");
  now += 7 * 3_600_000; result = { status: "public", url: "https://www.toutiao.com/item/18/" }; await tick();
  assert.equal(geo.snapshot().publications[0].url, "", "别的平台的链接不收");
  now += 7 * 3_600_000; result = { status: "public", url: "https://baijiahao.baidu.com/s?id=18" }; await tick();
  state = geo.snapshot();
  assert.equal(state.publications[0].url, "https://baijiahao.baidu.com/s?id=18"); assert.equal(state.stats.cited, 2, "补到链接后，之前的引用认回来");
  now += DAY; await tick();
  assert.equal(checks.length, 3, "有链接后不再查");
  await w.end(geo);

  let tries = 0;
  const never = world({ clock: () => now, state: { publications: [publication] }, check: async () => { tries += 1; return { status: "unchecked" }; } }), other = never.make();
  for (let i = 0; i < 6; i++) { now += 7 * 3_600_000; other.tick(); await sleep(20); }
  assert.equal(tries, 3, "最多补 3 次");
  await never.end(other);
}

async function sohuRecheck() {
  // 之前停在“审核中”、已经不再查的搜狐文章：打开后重新查一次，公开的连链接一起记下。
  let checks = 0;
  const w = world({ engines: ["sohu"], state: { publications: [{ id: "s1", articleId: "a1", title: "t", platform: "sohu", accountId: "sohu1", status: "reviewing", url: "", clickedAt: ago(2), checks: 5, lookupEnded: true, reason: "" }] }, check: async () => { checks += 1; return { status: "public", url: "https://www.sohu.com/a/90_12" }; } }), geo = w.make();
  geo.tick(); await sleep(20);
  const [item] = geo.snapshot().publications;
  assert.deepEqual([checks, item.status, item.url], [1, "public", "https://www.sohu.com/a/90_12"]);
  await w.end(geo);
}

(async () => {
  links(); mentions(); numbers(); sources(); listLinks(); sohuList();
  await rounds(); await oldRecords(); await sohuRecheck();
  console.log("geo workbench visibility self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
