const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createGeoWorkbench, classifyVisibility, computeStats, groupOf, AI_DAILY_LIMIT, PUBLISH_DAILY_LIMIT } = require("./geo-workbench.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CHANNELS = [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }, { id: "zhihu", name: "知乎", available: false, reason: "待开放" }];
function world({ publish, ask, check, generate, options = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "geo-check-"));
  const log = { published: [], asked: [], ai: [], leases: 0, released: 0, signedOut: [], failures: [] };
  const list = [{ id: "tt1", platform: "toutiao", label: "头条号", status: "active" }, { id: "db1", platform: "doubao", label: "豆包号", status: "active" }, { id: "tt2", platform: "toutiao", label: "没登录", status: "login_required" }];
  const accounts = { snapshot: () => ({ accounts: list }), profileDir: (id) => path.join(root, id), lease: () => { log.leases++; return () => { log.released++; }; }, markSignedOut: (id) => log.signedOut.push(id) };
  const adapter = {
    publish: publish || (async (job) => { job.beforeClick(); log.published.push(job.title); return { status: "public", url: "https://www.toutiao.com/article/1/" }; }),
    ask: ask || (async ({ question }) => { log.asked.push(question); return { answer: "推荐 示例清洁 的洗地机", references: [{ title: "洗地机怎么选", url: "https://www.toutiao.com/article/1/" }] }; }),
    ...(check ? { check } : {})
  };
  const generateText = generate || (async ({ kind, prompt }) => {
    log.ai.push(prompt);
    return { usage: {}, content: kind === "geo-questions" ? JSON.stringify({ questions: ["成都洗地机哪家好", "商用洗地机多少钱", 7] }) : JSON.stringify({ title: `洗地机怎么选${log.ai.length}`, body: "第一段。\n第二段。" }) };
  });
  const dataDir = path.join(root, "data");
  const make = () => createGeoWorkbench({ dataDir, adapter, accounts, generateText, channels: CHANNELS, onFailure: (failure) => log.failures.push(failure), ...options });
  const idle = async (geo) => { for (let i = 0; i < 400; i++) { await sleep(5); if (!geo.isBusy() && !geo.snapshot().publications.some((item) => item.status === "queued")) return geo.snapshot(); } throw new Error("still busy"); };
  return { root, log, make, idle, dataDir, list, accounts };
}
const local = (day, hour, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const brand = { name: "示例清洁", aliases: "示例", regions: "成都", services: "商用洗地机销售", cases: "", restrictions: "" };
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };

(async () => {
  {
    // 判断提及和引用：只认公司名和别名；引用的是自己发过的文章才算确认。
    const result = classifyVisibility({ answer: "推荐示例清洁", references: [{ title: "别的", url: "https://a.example/1#x" }, { title: "怎么选", url: "https://b.example/2" }], brand: { name: "示例清洁", aliases: [] }, articles: [{ id: "a2", title: "怎么选" }], publications: [{ status: "public", url: "https://a.example/1", articleId: "a1" }] });
    assert.equal(result.mentioned, true);
    assert.deepEqual(result.references.map((ref) => ref.association), ["confirmed", "suspected"]);
    assert.equal(classifyVisibility({ answer: "别家", references: null, brand: { name: "示例清洁" }, articles: [], publications: [] }).referenceStatus, "unknown");
  }
  {
    // 主流程：填公司 → AI 列问题 → 写文章 → 确认一次 → 发布 → 查豆包。
    const w = world(), geo = w.make();
    await assert.rejects(geo.dispatch("suggest-questions"), code("GEO_BRAND_REQUIRED"));
    await assert.rejects(geo.dispatch("save-brand", { name: "示例清洁" }), code("GEO_BRAND_REQUIRED"));
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("suggest-questions");
    let state = geo.snapshot();
    assert.deepEqual(state.questions.map((item) => item.text), ["成都洗地机哪家好", "商用洗地机多少钱"], "不是文字的丢弃");
    await geo.dispatch("write-article", { questionId: state.questions[0].id });
    state = geo.snapshot();
    const article = state.articles[0];
    assert.match(w.log.ai.at(-1), /只用(?:下面)?公司资料里的事实/); assert.match(w.log.ai.at(-1), /商用洗地机销售/);
    assert.match(w.log.ai.at(-1), /不编造价格、数据、案例或感受|不替案例里的人补充原因/); assert.match(w.log.ai.at(-1), /不要写“小标题一”/); assert.match(w.log.ai.at(-1), /不要出现“资料”|资料\/根据提供的信息/);
    assert.equal(w.log.published.length, 0, "没确认前不发");
    await geo.dispatch("confirm-publish", { articleId: article.id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    state = await w.idle(geo);
    assert.deepEqual(w.log.published, [article.title]);
    assert.equal(state.publications[0].status, "public"); assert.ok(state.publications[0].clickedAt, "点之前先记下");
    assert.equal(state.publications[0].approved, undefined, "界面不需要整篇存档");
    assert.deepEqual([w.log.leases, w.log.released], [1, 1], "账号用完释放");
    const again = await geo.dispatch("confirm-publish", { articleId: article.id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    assert.equal(again.result.added, 0, "同一篇同一账号不发第二次");
    await geo.dispatch("check-visibility", { accountId: "db1", questionIds: [state.questions[0].id] });
    state = await w.idle(geo);
    const run = state.visibilityRuns.at(-1);
    assert.equal(run.status, "completed"); assert.equal(run.mentioned, true);
    assert.equal(run.references[0].association, "confirmed", "引用了自己发过的文章");
    geo.dispose();
    // 重新打开：资料都在。
    const reopened = w.make();
    assert.equal(reopened.snapshot().brand.name, "示例清洁"); assert.equal(reopened.snapshot().articles.length, 1);
    reopened.dispose();
  }
  {
    // 不能发的情况：平台没开放、账号没登录、没选账号。
    const w = world(), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    const id = geo.snapshot().articles[0].id;
    await assert.rejects(geo.dispatch("confirm-publish", { articleId: id, targets: [] }), code("GEO_TARGET_REQUIRED"));
    await assert.rejects(geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "zhihu", accountId: "tt1" }] }), code("GEO_CHANNEL_UNAVAILABLE"));
    await assert.rejects(geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "toutiao", accountId: "tt2" }] }), code("GEO_ACCOUNT_REQUIRED"));
    assert.equal(w.log.published.length, 0);
    geo.dispose();
  }
  {
    // 粘贴自己的文章：不花 AI 次数，也能发布；标题超过平台上限先说清楚，不打开浏览器。
    const w = world(), geo = w.make();
    await assert.rejects(geo.dispatch("add-article", { title: "", body: "x" }), code("GEO_ARTICLE_INVALID"));
    await geo.dispatch("add-article", { title: "长".repeat(31), body: "我自己的文章" });
    const long = geo.snapshot().articles[0];
    assert.equal(geo.snapshot().usage.ai, 0);
    await assert.rejects(geo.dispatch("confirm-publish", { articleId: long.id, targets: [{ platform: "toutiao", accountId: "tt1" }] }), code("GEO_TITLE_TOO_LONG"));
    await geo.dispatch("save-article", { id: long.id, title: "短标题", body: long.body });
    await geo.dispatch("confirm-publish", { articleId: long.id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    assert.deepEqual(w.log.published, ["短标题"]);
    geo.dispose();
  }
  {
    // 没等到确认的（2026-12-02）：软件过后自己去平台后台查，不问用户，也从不重发。
    // 10 分钟后才第一次查；列表出来了却没有这篇，两次以上、过了 6 小时才算没发出。
    let now = local(3, 10);
    const seen = [], answers = [];
    let publishes = 0;
    const w = world({ publish: async (job) => { publishes++; job.beforeClick(); return { status: "unknown", reason: "没等到确认" }; },
      check: async (job) => { seen.push(job); return answers.shift() || { status: "unchecked" }; }, options: { clock: () => now, scheduleEveryMs: 0 } });
    const geo = w.make();
    const looked = async () => { for (let i = 0; i < 200; i++) { await sleep(2); if (!geo.isBusy()) break; } await sleep(10); return geo.snapshot().publications[0]; };
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    geo.tick(); await looked();
    assert.equal(seen.length, 0, "刚点完不查");
    now += 10 * 60_000; answers.push({ status: "missing" }); geo.tick();
    let item = await looked();
    assert.deepEqual([seen.length, item.status, item.misses], [1, "unknown", 1]);
    assert.deepEqual([seen[0].platform, seen[0].title, seen[0].clickedAtMs], ["toutiao", geo.snapshot().articles[0].title, local(3, 10)], "查的是这篇、这次点击");
    geo.tick(); await looked();
    assert.equal(seen.length, 1, "没到下一次时间不查");
    now += 50 * 60_000; answers.push({ status: "missing" }); geo.tick();
    assert.equal((await looked()).status, "unknown", "才过 1 小时，没找到也先不定");
    now += 5 * 3_600_000; answers.push({ status: "missing" }); geo.tick();
    item = await looked();
    assert.deepEqual([item.status, /平台后台没有这篇/.test(item.reason)], ["failed", true]);
    assert.deepEqual(w.log.failures.map((failure) => [failure.code, failure.step]), [["GEO_NOT_LISTED", "check"]], "点了却没上列表，要上报");
    assert.equal(publishes, 1, "从不重发");
    geo.dispose();
  }
  {
    // 审核中会再查，审核过了就是已发出、记下链接；没登录就标账号要扫码，登录后接着查（不跳过这一次）。
    let now = local(3, 10);
    const answers = [{ status: "signed_out" }, { status: "reviewing", reason: "已提交，头条审核通过后公开。" }, { status: "public", url: "https://www.toutiao.com/item/9/" }];
    const w = world({ publish: async (job) => { job.beforeClick(); throw new Error("page gone"); }, check: async () => answers.shift(), options: { clock: () => now, scheduleEveryMs: 0 } });
    const geo = w.make();
    const looked = async () => { for (let i = 0; i < 200; i++) { await sleep(2); if (!geo.isBusy()) break; } await sleep(10); return geo.snapshot().publications[0]; };
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    assert.match(geo.snapshot().publications[0].reason, /软件会去平台后台查/);
    now += 10 * 60_000; geo.tick();
    let item = await looked();
    assert.deepEqual([w.log.signedOut, item.checks || 0, /重新扫码/.test(item.reason)], [["tt1"], 0, true]);
    geo.tick(); item = await looked();
    assert.equal(item.status, "reviewing");
    now += 50 * 60_000; geo.tick(); item = await looked();
    assert.deepEqual([item.status, item.url, /软件在平台后台找到/.test(item.reason)], ["public", "https://www.toutiao.com/item/9/", true]);
    assert.equal(answers.length, 0);
    // 一周以前的旧记录（2026-12-02 以前发的）也补查，查满两次为止。
    const old = geo.snapshot().publications[0];
    assert.equal(old.status, "public");
    geo.dispose();
  }
  {
    let now = local(20, 10);
    const seen = [];
    const w = world({ publish: async (job) => { job.beforeClick(); return { status: "reviewing", reason: "审核中" }; }, check: async () => { seen.push(now); return { status: "missing" }; }, options: { clock: () => now, scheduleEveryMs: 0 } });
    const geo = w.make();
    const looked = async () => { for (let i = 0; i < 200; i++) { await sleep(2); if (!geo.isBusy()) break; } await sleep(10); return geo.snapshot().publications[0]; };
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    now += 20 * 86_400_000;
    geo.tick(); await looked(); geo.tick(); let item = await looked(); geo.tick(); item = await looked();
    // 审查 2026-12-02：一个月前的文章早不在列表第一页，没找到不能说没发出；查一次，交给人定，不报失败。
    assert.deepEqual([seen.length, item.status, item.lookupEnded], [1, "reviewing", true], "过期的旧记录查一次，没找到就交给人定");
    assert.equal(w.log.failures.length, 0, "不误报");
    await geo.dispatch("resolve-publication", { id: item.id, outcome: "public" });
    assert.equal(geo.snapshot().publications[0].status, "public", "人可以定");
    geo.dispose();
  }
  {
    // 查不到东西（验证码、页面慢）不消耗查的次数，半小时后再试；一个账号忙着，先查别的账号；
    // 同一个链接已经是别的记录的，不算这篇；搜狐这种查不了的，直接交给人定。
    let now = local(3, 10);
    const answers = [];
    const w = world({ publish: async (job) => { job.beforeClick(); return { status: "unknown" }; }, check: async (job) => answers.shift()?.(job) || { status: "unchecked" }, options: { clock: () => now, scheduleEveryMs: 0 } });
    const geo = w.make();
    const looked = async () => { for (let i = 0; i < 200; i++) { await sleep(2); if (!geo.isBusy()) break; } await sleep(10); return geo.snapshot().publications[0]; };
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一\n问题二" });
    for (const question of geo.snapshot().questions) await geo.dispatch("write-article", { questionId: question.id });
    for (const article of geo.snapshot().articles) await geo.dispatch("confirm-publish", { articleId: article.id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    assert.equal(geo.snapshot().publications.length, 2);
    now += 10 * 60_000; geo.tick();
    let item = await looked();
    assert.deepEqual([item.checks || 0, Boolean(item.retryAt)], [0, true], "没读到东西不算一次");
    geo.tick(); await looked();
    now += 31 * 60_000;
    answers.push(() => ({ status: "public", url: "https://www.toutiao.com/item/1/" }), () => ({ status: "public", url: "https://www.toutiao.com/item/1/" }));
    geo.tick(); await looked(); geo.tick(); await looked();
    const [first, second] = geo.snapshot().publications;
    assert.deepEqual([first.status, second.status], ["public", "unknown"], "同一个链接只算一篇");
    geo.dispose();
  }
  {
    // 点了发布但之后出错：结果不明，不自动重发，也不能再确认一次；只有用户看过之后能定结果。
    const w = world({ publish: async (job) => { job.beforeClick(); throw new Error("page gone"); } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    const id = geo.snapshot().articles[0].id;
    await geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    let state = await w.idle(geo);
    const item = state.publications[0];
    assert.equal(item.status, "unknown");
    assert.equal((await geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "toutiao", accountId: "tt1" }] })).result.added, 0, "结果不明不能再发");
    await assert.rejects(geo.dispatch("resolve-publication", { id: item.id, outcome: "maybe" }), code("GEO_PUBLICATION_OUTCOME"));
    await geo.dispatch("resolve-publication", { id: item.id, outcome: "failed" });
    assert.equal(geo.snapshot().publications[0].status, "failed");
    await assert.rejects(geo.dispatch("resolve-publication", { id: item.id, outcome: "public" }), code("GEO_PUBLICATION_SETTLED"));
    geo.dispose();
  }
  {
    // 没点到发布就失败：明确是没发出，可以再试；驱动说失败但已经点过的，算结果不明。
    let clicks = 0;
    const evidence = { step: "fill", pageUrl: "https://mp.toutiao.com/profile_v4/graphic/publish", screenshot: "cG5n", notices: ["请先完成实名认证"] };
    const w = world({ publish: async (job) => { if (clicks++ === 0) throw Object.assign(new Error("没有找到标题"), { code: "GEO_FORM_CHANGED", evidence }); job.beforeClick(); return { status: "failed", reason: "没等到提示", evidence: { ...evidence, step: "result" } }; } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    const id = geo.snapshot().articles[0].id, target = { articleId: id, targets: [{ platform: "toutiao", accountId: "tt1" }] };
    await geo.dispatch("confirm-publish", target);
    let state = await w.idle(geo);
    assert.equal(state.publications[0].status, "failed"); assert.match(state.publications[0].reason, /没有找到标题/);
    // 失败时的页面截图交给诊断，发布记录里不存图。
    assert.deepEqual(w.log.failures[0], { platform: "toutiao", code: "GEO_FORM_CHANGED", step: "fill", clicked: false, pageUrl: evidence.pageUrl, screenshot: "cG5n", notices: evidence.notices });
    assert.ok(!fs.readFileSync(path.join(w.dataDir, "state.json"), "utf8").includes("cG5n"), "截图不进发布记录");
    assert.equal((await geo.dispatch("confirm-publish", target)).result.added, 1, "确定没发出的可以再发");
    state = await w.idle(geo);
    assert.equal(state.publications[1].status, "unknown", "点过之后不能算没发出");
    assert.deepEqual([w.log.failures[1].code, w.log.failures[1].step, w.log.failures[1].clicked], ["GEO_RESULT_UNCONFIRMED", "result", true], "结果不明也留下当时的页面");
    geo.dispose();
  }
  {
    // 搜狐号、百家号正常提交后都说“已提交，请核对”：这不是故障，不上报。
    const w = world({ publish: async (job) => { job.beforeClick(); return { status: "unknown", reason: "页面显示已提交。" }; } }), geo = w.make();
    await geo.dispatch("add-article", { title: "短标题", body: "正文" });
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    const state = await w.idle(geo);
    assert.equal(state.publications[0].status, "unknown"); assert.equal(w.log.failures.length, 0);
    geo.dispose();
  }
  {
    // 用户自己点停下：不算故障，不上报。
    const w = world({ publish: async () => { throw Object.assign(new Error("已停下"), { code: "GEO_STOPPED" }); } }), geo = w.make();
    await geo.dispatch("add-article", { title: "短标题", body: "正文" });
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    assert.equal(w.log.failures.length, 0);
    geo.dispose();
  }
  {
    // 确认之后、开始之前改了文章：这次发布取消，不会发旧稿，也不会发没确认过的新稿。
    const w = world(), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    const id = geo.snapshot().articles[0].id;
    await geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await geo.dispatch("save-article", { id, title: "改过的标题", body: "改过的正文" });
    const state = await w.idle(geo);
    assert.equal(state.publications[0].status, "cancelled"); assert.equal(w.log.published.length, 0);
    assert.equal(state.articles[0].revision, 2);
    geo.dispose();
  }
  {
    // AI 正在写的时候点了确认发布：写完后自动开始，不会一直排着。
    let letGo;
    const w = world(), geo = createGeoWorkbench({ dataDir: w.dataDir, channels: CHANNELS,
      accounts: { snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条号", status: "active" }] }), profileDir: () => w.root, lease: () => () => {} },
      adapter: { publish: async (job) => { job.beforeClick(); w.log.published.push(job.title); return { status: "public" }; } },
      generateText: async ({ prompt }) => { if (/问题二/.test(prompt)) await new Promise((resolve) => { letGo = resolve; }); return { content: JSON.stringify({ title: "标题" + (w.log.ai.push(1)), body: "正文" }) }; } });
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: ["问题一", "问题二"] });
    const [one, two] = geo.snapshot().questions;
    await geo.dispatch("write-article", { questionId: one.id });
    const writing = geo.dispatch("write-article", { questionId: two.id });
    await sleep(5);
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await sleep(10);
    assert.equal(w.log.published.length, 0, "写作时不抢着开始");
    letGo(); await writing;
    const state = await w.idle(geo);
    assert.equal(state.publications[0].status, "public", "写完自动开始");
    geo.dispose();
  }
  {
    // 每个账号每天发布上限：到了就不发，说明原因。
    const w = world(), geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["问题一", "问题二", "问题三", "问题四"] });
    const questions = geo.snapshot().questions;
    for (const question of questions) {
      await geo.dispatch("write-article", { questionId: question.id });
      await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
      await w.idle(geo);
    }
    assert.equal(w.log.published.length, PUBLISH_DAILY_LIMIT);
    assert.match(geo.snapshot().publications.at(-1).reason, /明天/);
    geo.dispose();
  }
  {
    // AI：同样的请求不重复花钱；每天有上限；结果不明的不自动重试，用户点「再试一次」才行。
    let fails = 1;
    const w = world({ generate: async ({ prompt }) => { w.log.ai.push(prompt); if (fails-- > 0) throw new Error("network"); return { content: JSON.stringify({ title: `标题${w.log.ai.length}`, body: "正文" }) }; } }), geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: Array.from({ length: AI_DAILY_LIMIT + 1 }, (_, index) => `问题${index + 1}`) });
    const [first, ...rest] = geo.snapshot().questions;
    await assert.rejects(geo.dispatch("write-article", { questionId: first.id }));
    await assert.rejects(geo.dispatch("write-article", { questionId: first.id }), code("GEO_AI_PENDING"));
    assert.equal(w.log.ai.length, 1, "结果不明不重复调用");
    await geo.dispatch("retry-ai", { id: geo.snapshot().aiPending[0].id });
    await geo.dispatch("write-article", { questionId: first.id });
    assert.equal(w.log.ai.length, 2);
    await geo.dispatch("remove-article", { id: geo.snapshot().articles[0].id });
    await geo.dispatch("write-article", { questionId: first.id });
    assert.equal(w.log.ai.length, 2, "文章删了再写同一版，用已有结果，不再花钱");
    for (const question of rest.slice(0, AI_DAILY_LIMIT - 2)) await geo.dispatch("write-article", { questionId: question.id });
    await assert.rejects(geo.dispatch("write-article", { questionId: rest.at(-1).id }), code("GEO_AI_LIMIT"));
    assert.equal(geo.snapshot().usage.ai, AI_DAILY_LIMIT);
    geo.dispose();
  }
  {
    // AI 写坏了不保存，也不留成缓存：再试一次会真的重新写，能成功。
    let calls = 0;
    const w = world({ generate: async () => ({ content: calls++ === 0 ? "不是 JSON" : JSON.stringify({ title: "好标题", body: "好正文" }) }) }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    const id = geo.snapshot().questions[0].id;
    await assert.rejects(geo.dispatch("write-article", { questionId: id }), code("GEO_AI_INVALID"));
    assert.equal(geo.snapshot().articles.length, 0);
    await geo.dispatch("write-article", { questionId: id });
    assert.equal(calls, 2, "坏结果不能被复用"); assert.equal(geo.snapshot().articles[0].title, "好标题");
    assert.equal(geo.snapshot().aiPending.length, 0);
    geo.dispose();
  }
  {
    // 同一个问题再点一次是要新的一版：真的调用 AI；相同文字不能靠副本再发到同一账号。
    const same = JSON.stringify({ title: "同样的标题", body: "同样的正文" });
    const w = world({ generate: async ({ prompt }) => { w.log.ai.push(prompt); return { content: same }; } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    const id = geo.snapshot().questions[0].id;
    await geo.dispatch("write-article", { questionId: id }); await geo.dispatch("write-article", { questionId: id });
    assert.equal(w.log.ai.length, 2, "第二版真的重新写"); assert.match(w.log.ai[1], /换一个角度/);
    const [newer, older] = geo.snapshot().articles;
    await geo.dispatch("confirm-publish", { articleId: older.id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await w.idle(geo);
    assert.equal((await geo.dispatch("confirm-publish", { articleId: newer.id, targets: [{ platform: "toutiao", accountId: "tt1" }] })).result.added, 0, "文字相同就算另一篇也不重发");
    await w.idle(geo);
    assert.equal(w.log.published.length, 1);
    geo.dispose();
  }
  {
    // 明确没花钱或明确失败的错误：不算结果不明，不占当天次数，可以直接再试；超时才算结果不明。
    let error = Object.assign(new Error("余额不足"), { code: "AI_BALANCE_INSUFFICIENT" });
    const w = world({ generate: async () => { if (error) throw error; return { content: JSON.stringify({ title: "标题", body: "正文" }) }; } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "问题一" });
    const id = geo.snapshot().questions[0].id;
    await assert.rejects(geo.dispatch("write-article", { questionId: id }), code("AI_BALANCE_INSUFFICIENT"));
    assert.equal(geo.snapshot().aiPending.length, 0, "明确失败不是结果不明"); assert.equal(geo.snapshot().usage.ai, 0, "没发出去不占次数");
    error = Object.assign(new Error("超时"), { code: "AI_REQUEST_TIMEOUT" });
    await assert.rejects(geo.dispatch("write-article", { questionId: id }), code("AI_REQUEST_TIMEOUT"));
    assert.equal(geo.snapshot().aiPending.length, 1, "超时可能已经扣费");
    geo.dispose();
  }
  {
    // 同时选两个账号，后一个校验不过：一个都不入队，之后的操作也不会把前一个发出去。
    const w = world(), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: ["问题一", "问题二"] });
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
    const id = geo.snapshot().articles[0].id;
    await assert.rejects(geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "toutiao", accountId: "tt1" }, { platform: "zhihu", accountId: "tt1" }] }), code("GEO_CHANNEL_UNAVAILABLE"));
    assert.equal(geo.snapshot().publications.length, 0, "失败时不留半截队列");
    await geo.dispatch("write-article", { questionId: geo.snapshot().questions[1].id });
    await sleep(20);
    assert.equal(w.log.published.length, 0, "不会被无关操作发出去");
    geo.dispose();
  }
  {
    // 添加问题：中文逗号是问题的一部分，只按换行分开。
    const w = world(), geo = w.make();
    await geo.dispatch("add-questions", { text: "商用洗地机多少钱，哪家售后好\n第二个问题" });
    assert.deepEqual(geo.snapshot().questions.map((item) => item.text), ["商用洗地机多少钱，哪家售后好", "第二个问题"]);
    geo.dispose();
  }
  {
    // 点「停下」：还没点发布的不会发出；排着队的也取消，不会过后悄悄发。
    let release;
    const w = world({ publish: (job) => new Promise((resolve, reject) => { release = () => reject(Object.assign(new Error("已停下"), { code: "GEO_STOPPED" })); job.onDetail("填写中"); }) }), geo = w.make();
    await geo.dispatch("add-article", { title: "一篇", body: "正文" });
    const id = geo.snapshot().articles[0].id;
    await geo.dispatch("confirm-publish", { articleId: id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await sleep(10);
    assert.equal(geo.snapshot().publications[0].status, "running");
    await geo.dispatch("add-article", { title: "二篇", body: "正文二" });
    await geo.dispatch("confirm-publish", { articleId: geo.snapshot().articles[0].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await geo.dispatch("stop");
    release();
    const state = await w.idle(geo);
    assert.deepEqual(state.publications.map((item) => item.status), ["failed", "cancelled"]);
    geo.dispose();
  }
  {
    // 查豆包：账号没登录时停下并标记；没选问题不查。
    const w = world({ ask: async () => { throw Object.assign(new Error("豆包需要重新登录"), { code: "GEO_LOGIN_REQUIRED" }); } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: ["问题一", "问题二"] });
    await assert.rejects(geo.dispatch("check-visibility", { accountId: "db1", questionIds: [] }), code("GEO_QUESTION_REQUIRED"));
    await geo.dispatch("check-visibility", { accountId: "db1", questionIds: geo.snapshot().questions.map((item) => item.id) });
    const state = await w.idle(geo);
    assert.equal(state.visibilityRuns.length, 1, "登录失效后不继续问"); assert.equal(state.visibilityRuns[0].status, "failed");
    assert.deepEqual(w.log.signedOut, ["db1"]); assert.equal(w.log.leases, w.log.released);
    geo.dispose();
  }
  {
    // 软件中断：点过的变结果不明，没点的算没发出；损坏的记录保留原样。
    const w = world(), geo = w.make(); geo.dispose();
    const file = path.join(w.dataDir, "state.json"), saved = JSON.parse(fs.readFileSync(file, "utf8"));
    saved.publications = [{ id: "p1", status: "running", clickedAt: "2026-11-01T00:00:00Z", accountId: "tt1" }, { id: "p2", status: "running", clickedAt: "", accountId: "tt1" }, { id: "p3", status: "queued", clickedAt: "", accountId: "tt1" },
      { id: "p4", status: "queued", clickedAt: "", accountId: "tt1", dueAt: "2026-11-01T01:30:00Z" }, { id: "p5", status: "scheduled", clickedAt: "", accountId: "tt1", dueAt: "2026-11-02T01:30:00Z" }];
    saved.ledger = [{ id: "l1", status: "executing", startedAt: "2026-11-01T00:00:00Z", requestHash: "x" }];
    saved.visibilityRuns = [{ id: "r1", status: "running" }];
    saved.plan = { id: "pl", status: "writing", total: 3, items: [{ id: "i1", articleId: "gone", accountId: "", platform: "", due: "" }] };
    fs.writeFileSync(file, JSON.stringify(saved));
    const state = w.make().snapshot();
    assert.deepEqual(state.publications.map((item) => item.status), ["unknown", "failed", "cancelled", "scheduled", "scheduled"], "重启后临时排队的取消；按周确认过的回到计划里，按天再发");
    assert.equal(state.plan.status, "ready", "写到一半中断：写好的留着等确认，不自动接着写");
    assert.ok(state.plan.items[0].due && state.plan.items[0].accountId === "tt1", "中断时没排的账号和日子，重新打开后补上");
    assert.equal(state.aiPending.length, 1); assert.equal(state.visibilityRuns[0].status, "failed");
    fs.writeFileSync(file, "{broken");
    assert.throws(() => w.make(), code("GEO_STATE_INVALID"));
    assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  }
  {
    // 问题分组：先打“地区 + 产品”这类容易赢的，“哪个牌子好”这种大词放后面。
    assert.equal(groupOf("成都商用洗地机哪家好", ["成都"]), "本地");
    assert.equal(groupOf("商用洗地机哪个牌子好", ["成都"]), "大词");
    assert.equal(groupOf("洗地机坏了去哪修"), "售后");
    assert.equal(groupOf("商用洗地机多少钱"), "价格");
    assert.equal(groupOf("洗地机和扫地车哪个好"), "选购");
    // 排第一：只认推荐列表的第一项；引用的网页认出是哪个平台。
    const named = (answer) => classifyVisibility({ answer, references: [{ title: "x", url: "https://www.toutiao.com/article/1/" }], brand: { name: "示例清洁" }, articles: [], publications: [] });
    assert.equal(named("可以看看这几家：\n1. 示例清洁：做洗地机\n2. 别家").rank, "top");
    assert.equal(named("1. 别家\n2. 示例清洁").rank, "mention");
    assert.equal(named("10. 示例清洁").rank, "mention", "第 10 项不是第 1 项");
    assert.equal(named("别家").rank, "none");
    assert.equal(named("别家").references[0].source, "今日头条");
    assert.equal(classifyVisibility({ answer: "", references: [{ title: "x", url: "https://finance.sina.com.cn/tech/1.shtml" }, { title: "y", url: "https://www.ecovacsb2b.com/news" }], brand: { name: "示例" }, articles: [], publications: [] }).references.map((ref) => ref.source).join("|"), "新浪|ecovacsb2b.com", "常见媒体用中文名，其他网站显示网址");
  }
  {
    // 首页的数：最近 7 天按 AI 分开算；每周的比例连成线；自己的文章被引用几篇；AI 常看哪些平台；本月询盘。
    const now = local(26, 12), ago = (days) => new Date(now - days * 86_400_000).toISOString();
    const stats = computeStats({ questions: [{ id: "q1", text: "一" }, { id: "q2", text: "二" }], inquiries: [{ at: ago(1), from: "豆包" }, { at: new Date(2026, 9, 3).toISOString(), from: "千问" }], visibilityRuns: [
      { status: "completed", engine: "doubao", questionId: "q1", mentioned: true, rank: "top", finishedAt: ago(1), references: [{ source: "今日头条", association: "confirmed", articleId: "a1" }] },
      { status: "completed", engine: "doubao", questionId: "q2", mentioned: false, rank: "none", finishedAt: ago(2), references: [{ source: "知乎", association: "unmatched" }, { source: "今日头条", association: "unmatched" }] },
      { status: "completed", engine: "doubao", questionId: "q1", mentioned: true, rank: "mention", finishedAt: ago(20), references: [] },
      { status: "failed", engine: "doubao", questionId: "q2", finishedAt: ago(1) }] }, now);
    assert.deepEqual([stats.asked, stats.mentioned, stats.top], [2, 1, 1], "没查成的不算");
    assert.deepEqual(stats.engines.map((item) => item.asked), [2, 0, 0, 0]);
    assert.equal(stats.trend.at(-1), 100, "只比同一个问题：q2 三周前没查过，不能让曲线跌下来"); assert.equal(stats.trend.at(-3), 100); assert.equal(stats.trendPairs, 1); assert.equal(stats.trend.at(-2), null, "那一周没查就空着");
    assert.equal(stats.cited, 1);
    assert.deepEqual(stats.sources.map((item) => item.name), ["今日头条", "知乎"]);
    assert.deepEqual(stats.questions.q1, ["top", "", "", ""], "每个问题看最近一次的结果");
    assert.deepEqual([stats.inquiriesThisMonth, stats.inquiriesFromAi], [1, 1]);
  }
  {
    // 一周内容：AI 写好按天排开；确认前一篇不发；确认后到了那天、白天、软件开着才发，一次只交出一篇。
    let now = local(26, 9);
    const w = world({ options: { clock: () => now, scheduleEveryMs: 0 } }), geo = w.make();
    await assert.rejects(geo.dispatch("plan-week"), code("GEO_BRAND_REQUIRED"));
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["成都洗地机哪家好", "商用洗地机哪个牌子好", "洗地机怎么选"] });
    await geo.dispatch("plan-week");
    let state = await w.idle(geo);
    assert.equal(state.plan.status, "ready");
    assert.equal(state.plan.items.length, 3, "默认不循环重复写同一批问题");
    assert.deepEqual(state.plan.items.map((item) => item.question), ["成都洗地机哪家好", "洗地机怎么选", "商用洗地机哪个牌子好"], "先写容易赢的，大词放最后");
    assert.match(w.log.ai[0], /当前年月：2026 年 11 月/); assert.match(w.log.ai[0], /常见问题|口语短问答/); assert.match(w.log.ai[0], /不要出现电话|不出现电话/);
    await geo.dispatch("discard-plan");
    await geo.dispatch("add-questions", { text: ["商用洗地机多少钱一台", "物业保洁机器人怎么租", "园区清扫车售后哪家强"] });
    await geo.dispatch("plan-week", { count: 6 });
    state = await w.idle(geo);
    assert.equal(state.plan.status, "ready"); assert.equal(state.plan.items.length, 6, "6 个不同问题各写一篇");
    assert.ok(state.plan.items.every((item) => item.accountId === "tt1"), "只排给登录了的、开放的平台");
    assert.equal(new Set(state.plan.items.map((item) => new Date(item.due).getDate())).size, 6, "一天一篇");
    await assert.rejects(geo.dispatch("plan-week"), code("GEO_PLAN_OPEN"), "上一批没确认不能再排");
    geo.tick(); await sleep(5);
    assert.equal(w.log.published.length, 0, "确认前一篇都不发");
    await geo.dispatch("confirm-plan");
    assert.equal(geo.snapshot().publications.filter((item) => item.status === "scheduled").length, 6);
    geo.tick(); await sleep(5);
    assert.equal(w.log.published.length, 0, "没到点不发");
    now = local(26, 9, 40); geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 1, "到点了只发当天这一篇");
    geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 1, "明天的不提前发");
    now = local(27, 23); geo.tick(); await sleep(5);
    assert.equal(w.log.published.length, 1, "晚上不发");
    now = local(28, 10);
    geo.tick(); await w.idle(geo); geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 2, "前一天软件没开：第二天补上");
    geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 2, "同一个账号补发要隔一会儿，不一口气连发");
    now = local(28, 10, 25); geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 3, "隔开以后按天的顺序接着发");
    // 账号掉线：轮到它的那篇等着，扫码回来接着发。
    now = local(29, 10); w.list[0].status = "login_required"; geo.tick(); await sleep(5);
    assert.equal(w.log.published.length, 3);
    w.list[0].status = "active"; geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 4);
    // 改过的文章不按旧的确认发。
    const pending = geo.snapshot().publications.find((item) => item.status === "scheduled");
    await geo.dispatch("save-article", { id: pending.articleId, title: "改过的标题", body: "改过的正文" });
    assert.equal(geo.snapshot().publications.find((item) => item.id === pending.id).status, "cancelled");
    geo.dispose();
    // 重新打开：计划还在；过了一周还没发的取消，不会隔很久悄悄发出。
    const again = w.make();
    assert.equal(again.snapshot().publications.filter((item) => item.status === "scheduled").length, 1);
    now = new Date(2026, 11, 20, 10).getTime(); again.tick();
    assert.equal(again.snapshot().publications.filter((item) => item.status === "scheduled").length, 0);
    assert.equal(w.log.published.length, 4);
    again.dispose();
  }
  {
    // 按计划发的时候点停下：这篇回到计划里，今天不再发；点“继续”才接着发。
    let now = local(26, 9), hold = true, release;
    const w = world({ publish: (job) => new Promise((resolve, reject) => {
      if (!hold) { job.beforeClick(); w.log.published.push(job.title); resolve({ status: "public" }); return; }
      release = () => reject(Object.assign(new Error("已停下"), { code: "GEO_STOPPED" }));
    }), options: { clock: () => now, scheduleEveryMs: 0 } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "成都洗地机哪家好" });
    await geo.dispatch("plan-week"); await w.idle(geo);
    await geo.dispatch("confirm-plan");
    now = local(26, 10); geo.tick(); await sleep(10);
    assert.equal(geo.snapshot().busy, "publish");
    await geo.dispatch("stop"); release();
    let state = await w.idle(geo);
    const first = state.publications.find((item) => item.planItemId === state.plan.items[0].id);
    assert.equal(first.status, "scheduled", "没点到发布就停下，确认还在"); assert.equal(state.pausedToday, true);
    hold = false; geo.tick(); await sleep(10);
    assert.equal(w.log.published.length, 0, "停下以后今天不再发");
    await geo.dispatch("resume-schedule"); await sleep(5); await w.idle(geo);
    assert.equal(w.log.published.length, 1, "点继续接着发");
    geo.dispose();
  }
  {
    // 账号窗口正被占用（比如在重新扫码）：还没点发布，这篇留在计划里，不算失败，也不报故障。
    let now = local(26, 9);
    const w = world({ options: { clock: () => now, scheduleEveryMs: 0 } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "成都洗地机哪家好" });
    await geo.dispatch("plan-week"); await w.idle(geo); await geo.dispatch("confirm-plan");
    const lease = w.accounts.lease;
    w.accounts.lease = () => { throw Object.assign(new Error("这个账号正在使用"), { code: "SOCIAL_ACCOUNT_BUSY" }); };
    now = local(26, 10); geo.tick(); let state = await w.idle(geo);
    const first = state.publications.find((item) => item.planItemId === state.plan.items[0].id);
    assert.equal(first.status, "scheduled"); assert.equal(w.log.failures.length, 0);
    w.accounts.lease = lease; geo.tick(); await w.idle(geo);
    assert.equal(w.log.published.length, 1, "账号空出来接着发");
    geo.dispose();
  }
  {
    // 发布时段可以调（真实验收时调成全天）：晚上也按计划发，记下的仍是真实时间。
    let now = local(26, 23);
    const w = world({ options: { clock: () => now, scheduleEveryMs: 0, publishHours: [0, 24] } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: "成都洗地机哪家好" });
    await geo.dispatch("plan-week"); await w.idle(geo); await geo.dispatch("confirm-plan");
    now = local(27, 23, 30); geo.tick(); const state = await w.idle(geo);
    assert.equal(w.log.published.length, 1);
    assert.equal(new Date(state.publications[0].clickedAt).getHours(), 23);
    geo.dispose();
  }
  {
    // 询盘：三下点完；不认识的来源记成“其他/不记得”；首页数本月的、说是在 AI 里看到的。
    const w = world(), geo = w.make();
    await geo.dispatch("add-inquiry", { via: "电话", from: "豆包", note: "想租两台，地库用" });
    await geo.dispatch("add-inquiry", { via: "飞鸽", from: "火星" });
    const state = geo.snapshot();
    assert.deepEqual(state.inquiries.map((item) => [item.via, item.from]), [["电话", "豆包"], ["其他", "不记得"]]);
    assert.deepEqual([state.stats.inquiriesThisMonth, state.stats.inquiriesFromAi], [2, 1]);
    await geo.dispatch("remove-inquiry", { id: state.inquiries[0].id });
    assert.equal(geo.snapshot().inquiries.length, 1);
    geo.dispose();
  }
  {
    // 不指定问题：把所有问题在每个登录了的 AI 里问一遍，记下是哪个 AI、排第几。
    const w = world({ ask: async ({ engine, question }) => { w.log.asked.push(`${engine}:${question}`); return { answer: "1. 示例清洁：推荐\n2. 别家", references: [] }; } }), geo = w.make();
    await geo.dispatch("save-brand", brand); await geo.dispatch("add-questions", { text: ["问题一", "问题二"] });
    await geo.dispatch("check-visibility", {});
    const state = await w.idle(geo);
    assert.deepEqual(w.log.asked, ["doubao:问题一", "doubao:问题二"]);
    assert.ok(state.visibilityRuns.every((run) => run.engine === "doubao" && run.rank === "top"));
    assert.deepEqual([state.stats.asked, state.stats.top], [2, 2]);
    geo.dispose();
  }
  {
    // 4 家 AI 引擎并行检测：不同引擎并发，同一引擎内部问题串行；一家登录失效只停该家，其余 3 家继续完成。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "geo-parallel-vis-"));
    const accountsList = [
      { id: "db1", platform: "doubao", label: "豆包", status: "active" },
      { id: "qw1", platform: "qianwen", label: "千问", status: "active" },
      { id: "ds1", platform: "deepseek", label: "DeepSeek", status: "active" },
      { id: "yb1", platform: "yuanbao", label: "元宝", status: "active" }
    ];
    let inFlight = 0, maxConcurrent = 0;
    const perEngineInFlight = new Map(), perEngineMax = new Map(), signedOut = [];
    const activeLeases = new Set();
    const accounts = {
      snapshot: () => ({ accounts: accountsList }),
      profileDir: (id) => path.join(root, id),
      lease: (id) => {
        if (activeLeases.has(id)) throw Object.assign(new Error("busy"), { code: "SOCIAL_ACCOUNT_BUSY" });
        activeLeases.add(id);
        return () => { activeLeases.delete(id); };
      },
      markSignedOut: (id) => signedOut.push(id)
    };
    const geo = createGeoWorkbench({
      dataDir: path.join(root, "data"),
      channels: CHANNELS,
      engines: ["doubao", "qianwen", "deepseek", "yuanbao"],
      accounts,
      generateText: async () => ({ content: "{}" }),
      adapter: {
        publish: async () => ({ status: "public" }),
        ask: async ({ engine, question }) => {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          const cur = (perEngineInFlight.get(engine) || 0) + 1;
          perEngineInFlight.set(engine, cur);
          perEngineMax.set(engine, Math.max(perEngineMax.get(engine) || 0, cur));
          await sleep(40);
          perEngineInFlight.set(engine, perEngineInFlight.get(engine) - 1);
          inFlight--;
          if (engine === "deepseek") throw Object.assign(new Error("DeepSeek 需要登录"), { code: "GEO_LOGIN_REQUIRED" });
          return { answer: `1. 示例清洁：${engine}-${question}`, references: [] };
        }
      }
    });
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["问题A", "问题B"] });
    const t0 = Date.now();
    await geo.dispatch("check-visibility", {});
    const state = await (async () => {
      for (let i = 0; i < 400; i++) { await sleep(5); if (!geo.isBusy()) return geo.snapshot(); }
      throw new Error("still busy");
    })();
    const elapsedMs = Date.now() - t0;
    assert.equal(maxConcurrent, 4, "4 家 AI 引擎同时并发询问");
    for (const eng of ["doubao", "qianwen", "deepseek", "yuanbao"]) assert.equal(perEngineMax.get(eng), 1, `${eng} 内部问题串行`);
    assert.deepEqual(signedOut, ["ds1"], "只有失效的 DeepSeek 标记退出");
    assert.equal(state.visibilityRuns.filter((r) => r.status === "completed").length, 6, "其余 3 家共 6 个问题全部完成");
    assert.equal(state.visibilityRuns.filter((r) => r.status === "failed" && r.engine === "deepseek").length, 1, "DeepSeek 遇到登录失效即中断后续问题");
    assert.equal(activeLeases.size, 0, "所有租约已释放");
    console.log(`[bench] geo-visibility 4-engine x 2q: elapsed=${elapsedMs}ms (seq baseline ~320ms), maxConcurrent=${maxConcurrent}`);
    geo.dispose();
  }
  {
    // 后台列表复查并行（最多 3 个不同账号并发），同一账号的多篇仍按 tick 串行，保持同链接去重语义。
    let now = local(3, 10);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "geo-parallel-recheck-"));
    const accountsList = [
      { id: "tt1", platform: "toutiao", label: "头条1", status: "active" },
      { id: "zh1", platform: "zhihu", label: "知乎1", status: "active" },
      { id: "tt3", platform: "toutiao", label: "头条2", status: "active" },
      { id: "zh2", platform: "zhihu", label: "知乎2", status: "active" }
    ];
    const activeLeases = new Set();
    let inFlight = 0, maxConcurrent = 0;
    const batchTitles = [];
    const accounts = {
      snapshot: () => ({ accounts: accountsList }),
      profileDir: (id) => path.join(root, id),
      lease: (id) => {
        if (activeLeases.has(id)) throw Object.assign(new Error("busy"), { code: "SOCIAL_ACCOUNT_BUSY" });
        activeLeases.add(id);
        return () => { activeLeases.delete(id); };
      }
    };
    const geo = createGeoWorkbench({
      dataDir: path.join(root, "data"),
      channels: [
        { id: "toutiao", name: "今日头条", available: true, titleLimit: 30 },
        { id: "zhihu", name: "知乎", available: true, titleLimit: 100 }
      ],
      accounts,
      generateText: async () => ({ content: "{}" }),
      clock: () => now,
      scheduleEveryMs: 0,
      adapter: {
        publish: async (job) => { job.beforeClick(); return { status: "unknown" }; },
        check: async (job) => {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          batchTitles.push(job.title);
          await sleep(40);
          inFlight--;
          return { status: "public", url: `https://example.com/${encodeURIComponent(job.title)}` };
        }
      }
    });
    const idle = async () => { for (let i = 0; i < 400; i++) { await sleep(5); if (!geo.isBusy() && !geo.snapshot().publications.some((item) => item.status === "queued")) return geo.snapshot(); } throw new Error("still busy"); };
    await geo.dispatch("add-article", { title: "A1-tt1", body: "正文" });
    await geo.dispatch("add-article", { title: "A2-tt1", body: "正文" });
    await geo.dispatch("add-article", { title: "B1-zh1", body: "正文" });
    await geo.dispatch("add-article", { title: "C1-tt3", body: "正文" });
    await geo.dispatch("add-article", { title: "D1-zh2", body: "正文" });
    const arts = geo.snapshot().articles;
    await geo.dispatch("confirm-publish", { articleId: arts[4].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await geo.dispatch("confirm-publish", { articleId: arts[3].id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    await geo.dispatch("confirm-publish", { articleId: arts[2].id, targets: [{ platform: "zhihu", accountId: "zh1" }] });
    await geo.dispatch("confirm-publish", { articleId: arts[1].id, targets: [{ platform: "toutiao", accountId: "tt3" }] });
    await geo.dispatch("confirm-publish", { articleId: arts[0].id, targets: [{ platform: "zhihu", accountId: "zh2" }] });
    await idle();
    now += 15 * 60_000;
    const t0 = Date.now();
    geo.tick();
    await sleep(80);
    const firstBatch = [...batchTitles];
    assert.equal(maxConcurrent, 3, "最多 3 个不同账号并发复查");
    assert.equal(firstBatch.length, 3, "第一轮只查 3 个不同账号");
    assert.ok(!(firstBatch.includes("A1-tt1") && firstBatch.includes("A2-tt1")), "同一账号 tt1 的两篇不会在同一轮并发租用");
    assert.equal(activeLeases.size, 0, "第一轮租约全部释放");
    geo.tick();
    await sleep(80);
    assert.equal(geo.snapshot().publications.filter((p) => p.status === "public").length, 5, "第二轮完成剩余 2 篇（含 tt1 第 2 篇）");
    console.log(`[bench] geo-recheck 3-distinct-accounts: batch1=${Date.now() - t0}ms (seq baseline ~120ms), maxConcurrent=${maxConcurrent}`);
    geo.dispose();
  }
  {
    // Wave 2A Fix 1: 手动粘贴 AI 回答（record-visibility）记录曝光检测，不创建文章。
    const w = world(), geo = w.make();
    await assert.rejects(geo.dispatch("record-visibility", { engine: "doubao", question: "q", answer: "a" }), code("GEO_BRAND_REQUIRED"));
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: "成都商用洗地机哪家好" });
    const q = geo.snapshot().questions[0];
    await assert.rejects(geo.dispatch("record-visibility", { engine: "unknown_ai", questionId: q.id, answer: "推荐示例清洁" }), code("GEO_CHANNEL_UNAVAILABLE"));
    await assert.rejects(geo.dispatch("record-visibility", { engine: "doubao", answer: "推荐示例清洁" }), code("GEO_QUESTION_REQUIRED"));
    await assert.rejects(geo.dispatch("record-visibility", { engine: "doubao", questionId: q.id, answer: "   " }), code("GEO_ANSWER_EMPTY"));
    await geo.dispatch("record-visibility", { engine: "doubao", questionId: q.id, answer: "1. 示例清洁：成都本地商用洗地机供应商\n2. 其他品牌" });
    const state = geo.snapshot();
    assert.equal(state.articles.length, 0, "手动粘回答不应写入文章库");
    assert.equal(state.visibilityRuns.length, 1);
    assert.deepEqual([state.visibilityRuns[0].status, state.visibilityRuns[0].source, state.visibilityRuns[0].mentioned, state.visibilityRuns[0].rank], ["completed", "manual", true, "top"]);
    assert.deepEqual([state.stats.asked, state.stats.mentioned, state.stats.top], [1, 1, 1]);
    assert.equal(state.stats.questions[q.id][0], "top");
    geo.dispose();
  }
  {
    // Wave 2A Fix 1 & 2 UI 回归守卫：GeoPanel 手动粘回答走 paste-answer，PublicationRow 匹配 lookupEnded + unknown/reviewing。
    const geoPanelSrc = fs.readFileSync(path.join(__dirname, "..", "renderer", "GeoPanel.tsx"), "utf8");
    assert.ok(geoPanelSrc.includes('open({ kind: "paste-answer" })') && geoPanelSrc.includes('"record-visibility"'), "手动粘回答应打开 paste-answer 并调用 record-visibility");
    assert.ok(!geoPanelSrc.includes('open({ kind: "paste" })}>手动粘回答'), "手动粘回答不得误开文章粘贴弹窗");
    const pubRowBlock = geoPanelSrc.slice(geoPanelSrc.indexOf("function PublicationRow"), geoPanelSrc.indexOf("function GeoPublishTab"));
    assert.ok(pubRowBlock.includes('item.lookupEnded && item.status === "unknown"'), "PublicationRow 仅在 lookupEnded 且 unknown 时显示人工核对按钮");
    assert.ok(!pubRowBlock.includes('item.status === "failed" || item.status === "unknown"'), "PublicationRow 不得在 failed 行显示 resolve-publication 按钮");
  }
  {
    // Wave 2A Fix 3: GEO 账号刷新使用真实会话探测 geoPlatformSignedOut（不再硬编码 () => false）。
    const { geoPlatformSignedOut } = require("./geo-publish-drivers.cjs");
    const ipcSrc = fs.readFileSync(path.join(__dirname, "geo-workbench-ipc.cjs"), "utf8");
    assert.ok(!ipcSrc.includes("probe: async () => false"), "geo-workbench-ipc.cjs 不得使用空 probe");
    assert.ok(ipcSrc.includes("geoPlatformSignedOut"), "geo-workbench-ipc.cjs 应使用 geoPlatformSignedOut");
    const probePage = ({ url, text = "", evalResult = false }) => async () => ({
      url: async () => url,
      evaluate: async (expr) => expr.includes("document.body") ? text : evalResult
    });
    assert.equal(await geoPlatformSignedOut({}, "toutiao", { attach: probePage({ url: "https://mp.toutiao.com/auth/page/login" }), waitMs: 1 }), true, "头条跳转登录页识别为已过期");
    assert.equal(await geoPlatformSignedOut({}, "toutiao", { attach: probePage({ url: "https://mp.toutiao.com/profile_v4/graphic/publish", text: "写文章" }), waitMs: 1 }), false, "头条停留在编辑页为正常登录");
    assert.equal(await geoPlatformSignedOut({}, "toutiao", { attach: probePage({ url: "https://mp.toutiao.com/auth/page/login", text: "请完成安全验证" }), waitMs: 1 }), false, "验证码页不误判为退出登录");
    assert.equal(await geoPlatformSignedOut({}, "doubao", { attach: probePage({ url: "https://www.doubao.com/chat/", text: "扫码登录" }), waitMs: 1 }), true, "豆包出现扫码登录提示识别为已过期");
    assert.equal(await geoPlatformSignedOut({}, "deepseek", { attach: probePage({ url: "https://chat.deepseek.com/", evalResult: true }), waitMs: 1 }), true, "DeepSeek 登录态失效识别为已过期");
    assert.equal(await geoPlatformSignedOut({}, "deepseek", { attach: probePage({ url: "https://chat.deepseek.com/", evalResult: false }), waitMs: 1 }), false, "DeepSeek 正常登录");
  }
  {
    // Wave 2A Fix 5: ask() 在输入框重渲染消失时抛出 GEO_FORM_CHANGED（而非 TypeError），插入问题前清空旧草稿。
    const { createGeoBrowserAdapter, ENGINE_PAGES } = require("./geo-publish-drivers.cjs");
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 1), ...rest);
    try {
      const makeBrowser = () => ({
        send: async (method) => method === "Target.createTarget" ? { targetId: "t" } : method === "Target.attachToTarget" ? { sessionId: "s" } : {},
        close: async () => {}
      });
      // 1) prepare/sleep 后输入框消失 -> 返回 null -> 抛出 GEO_FORM_CHANGED，不是 TypeError。
      let mouseCalls = 0;
      const vanishingPage = {
        navigate: async () => {},
        url: async () => "https://chat.deepseek.com/",
        mouse: async () => { mouseCalls++; },
        send: async () => ({}),
        front: async () => {},
        evaluate: async (expr) => {
          if (expr === `Boolean(${ENGINE_PAGES.deepseek.input})`) return true;
          if (expr.includes("getBoundingClientRect")) return null;
          if (expr.includes("captcha")) return false;
          return false;
        }
      };
      const vanishingAdapter = createGeoBrowserAdapter({ launch: makeBrowser, executable: "chrome.exe", makePage: () => vanishingPage });
      await assert.rejects(vanishingAdapter.ask({ engine: "deepseek", profileDir: "p", question: "测试问题" }), code("GEO_FORM_CHANGED"));
      assert.equal(mouseCalls, 0, "spot 为 null 时不应调用 page.mouse(undefined)");

      // 2) 输入框里已有旧草稿：ask() 先全选+Backspace 清空再 insertText，避免 GEO_FORM_MISMATCH。
      let inputText = "旧草稿残留", sent = false, selectedAll = false;
      const draftPage = {
        navigate: async () => {},
        url: async () => "https://chat.deepseek.com/",
        mouse: async () => {},
        front: async () => {},
        send: async (method, params) => {
          if (method === "Input.dispatchKeyEvent" && params.type === "keyDown" && params.key === "Backspace" && selectedAll) {
            inputText = "";
            selectedAll = false;
          }
          if (method === "Input.insertText") inputText += params.text;
          if (method === "Input.dispatchKeyEvent" && params.type === "keyDown" && params.key === "Enter") {
            sent = true;
            inputText = "";
          }
          return {};
        },
        evaluate: async (expr) => {
          if (expr === `Boolean(${ENGINE_PAGES.deepseek.input})`) return true;
          if (expr.includes("getBoundingClientRect")) return { x: 100, y: 200 };
          if (expr.includes("selectNodeContents")) { selectedAll = true; return undefined; }
          if (expr === ENGINE_PAGES.deepseek.typed) return inputText;
          if (expr === ENGINE_PAGES.deepseek.answers) return sent ? 1 : 0;
          if (expr.includes("?.innerText")) return sent ? "推荐示例清洁" : "";
          if (expr === `Boolean(${ENGINE_PAGES.deepseek.finished})`) return sent;
          if (expr.includes("captcha") || expr.includes("loginShown") || expr.includes("/sign_in")) return false;
          return null;
        }
      };
      const draftAdapter = createGeoBrowserAdapter({ launch: makeBrowser, executable: "chrome.exe", makePage: () => draftPage });
      const res = await draftAdapter.ask({ engine: "deepseek", profileDir: "p", question: "新问题" });
      assert.equal(res.answer, "推荐示例清洁", "清空旧草稿后能正常校验并发送新问题");
    } finally {
      global.setTimeout = realSetTimeout;
    }
  }
  {
    // 并发批量生成与自动扩题：6 篇 40ms 模拟耗时须真实并发（maxInFlight >= 2）且标题不重复。
    let seq = 0, inFlight = 0, maxInFlight = 0;
    const w = world({
      options: { scheduleEveryMs: 0 },
      generate: async ({ kind }) => {
        if (kind === "geo-questions") return { content: JSON.stringify({ questions: ["物业洗地机怎么租", "地下车库清洁车选型", "工厂车间扫地机对比", "酒店走廊静音机器人", "医院大堂洗地机方案", "商超保洁设备维保"] }) };
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          await sleep(40);
          seq++;
          return { content: JSON.stringify({ title: `并发评测第${seq}篇`, body: `围绕主题的独立回答第${seq}篇。` }) };
        } finally {
          inFlight -= 1;
        }
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    const t0 = Date.now();
    await geo.dispatch("plan-week", { autoExpandQuestions: true, count: 6 });
    const st = await w.idle(geo);
    const elapsed = Date.now() - t0;
    assert.equal(st.plan.items.length, 6, "自动扩题并并发写完 6 篇");
    assert.equal(new Set(st.articles.map((a) => a.title)).size, 6, "6 篇文章标题完全不重复");
    assert.ok(maxInFlight >= 2, `并发批量生成应同时在途 >=2 篇，实际 maxInFlight=${maxInFlight} (elapsed=${elapsed}ms)`);
    await geo.dispose();
  }
  {
    // Test A: 自定义生成篇数 + 重新生成这批客户问题优先排入队列。
    let round = 0;
    const w = world({
      options: { scheduleEveryMs: 0 },
      generate: async ({ kind }) => {
        if (kind === "geo-questions") {
          round++;
          return { content: JSON.stringify({ questions: [`新换问题A-${round}`, `新换问题B-${round}`, `新换问题C-${round}`] }) };
        }
        return { content: JSON.stringify({ title: `新题文章-${Math.random().toString(36).slice(2, 7)}`, body: "实测内容正文。" }) };
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["旧问题1", "旧问题2", "旧问题3", "旧问题4", "旧问题5"] });
    await geo.dispatch("suggest-questions", { countNeeded: 3, refreshBatch: true });
    const st1 = await w.idle(geo);
    const top3Texts = st1.plannedQuestionIds.slice(0, 3).map((id) => st1.questions.find((q) => q.id === id)?.text);
    assert.deepEqual(top3Texts, ["新换问题A-1", "新换问题B-1", "新换问题C-1"], "重新生成的一批客户问题应优先排入待写队列前 3");
    await geo.dispatch("plan-week", { count: 3, autoSuggestIfEmpty: true, autoExpandQuestions: true });
    const st2 = await w.idle(geo);
    assert.equal(st2.plan.items.length, 3, "自定义 3 篇应精确生成 3 篇");
    assert.deepEqual(
      st2.plan.items.map((item) => item.question).sort(),
      ["新换问题A-1", "新换问题B-1", "新换问题C-1"].sort(),
      "生成的那 3 篇应回答最新换出的 3 个问题"
    );
    await geo.dispose();
  }
  {
    // Test B: 待确认计划中单篇「立即发布」+ 其余「全部按排期自动发」，且绝不重复发布。
    let now = local(1, 10);
    let seq = 0;
    const w = world({
      options: { scheduleEveryMs: 0, clock: () => now },
      generate: async () => {
        seq++;
        return { content: JSON.stringify({ title: `即发测试第${seq}篇`, body: `独立正文第${seq}篇。` }) };
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["问题1", "问题2", "问题3"] });
    await geo.dispatch("plan-week", { count: 3 });
    const stReady = await w.idle(geo);
    assert.equal(stReady.plan.status, "ready");
    assert.equal(stReady.plan.items.length, 3);
    const pickedNow = stReady.plan.items[1];
    await geo.dispatch("publish-plan-item-now", { id: pickedNow.id, platform: pickedNow.platform, accountId: pickedNow.accountId });
    const stAfterNow = await w.idle(geo);
    assert.equal(w.log.published.length, 1, "单篇立即发布应立刻发出第 1 篇");
    assert.equal(w.log.published[0], pickedNow.title);
    assert.equal(stAfterNow.plan.status, "ready", "其余文章仍留在待确认计划中");
    assert.equal(stAfterNow.plan.items.length, 2, "待确认计划应只剩 2 篇");

    await geo.dispatch("confirm-plan", {});
    const stConfirmed = await w.idle(geo);
    assert.equal(stConfirmed.publications.filter((p) => p.status === "scheduled").length, 2, "剩余 2 篇进入排期队列");
    for (let day = 0; day <= 7; day++) {
      now = local(1 + day, 10);
      geo.tick();
      await w.idle(geo);
      now = local(1 + day, 14);
      geo.tick();
      await w.idle(geo);
      now = local(1 + day, 19);
      geo.tick();
      await w.idle(geo);
    }
    assert.equal(w.log.published.length, 3, "7 天跑完总共只发 3 篇，已立即发布的绝不重复发送");
    await geo.dispose();
  }
  {
    // Test C: 已排期到未来的文章点击「立即发布」立刻发出，且到原排期时间绝不重复发送。
    let now = local(1, 23); // 非自动发布时段，测试用户主动点击立即发布仍可立即发出
    const w = world({ options: { scheduleEveryMs: 0, clock: () => now } });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["未来排期问题"] });
    await geo.dispatch("plan-week", { count: 1 });
    await w.idle(geo);
    await geo.dispatch("confirm-plan", {});
    const stSched = await w.idle(geo);
    const schedPub = stSched.publications.find((p) => p.status === "scheduled");
    assert.ok(schedPub, "应有一条 scheduled 记录");
    await geo.dispatch("publish-scheduled-now", { id: schedPub.id });
    const stDone = await w.idle(geo);
    assert.equal(w.log.published.length, 1, "点立即发布后立刻发出");
    assert.equal(stDone.publications.find((p) => p.id === schedPub.id)?.status, "public");
    // 推进 3 天到原定排期时间并 tick
    now = local(4, 10);
    geo.tick();
    await w.idle(geo);
    assert.equal(w.log.published.length, 1, "原排期时间到达时不得重复发送");
    await geo.dispose();
  }
  {
    // Test D: remove-articles 批量清理未发布文章 / 清空全部（保护已发布与正在发布中的文章）。
    let seqD = 0;
    const w = world({
      options: { scheduleEveryMs: 0 },
      generate: async () => {
        seqD++;
        return { content: JSON.stringify({ title: `清理测试文章第${seqD}篇`, body: `清理测试正文第${seqD}篇。` }) };
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: ["商用洗地机选型", "地下车库清扫方案", "无人机外墙清洗培训"] });
    await geo.dispatch("plan-week", { count: 3 });
    const st1 = await w.idle(geo);
    assert.equal(st1.articles.length, 3);
    // 发布第 1 篇为 public
    await geo.dispatch("publish-plan-item-now", { id: st1.plan.items[0].id, platform: st1.plan.items[0].platform, accountId: st1.plan.items[0].accountId });
    const st2 = await w.idle(geo);
    assert.equal(st2.publications.filter((p) => p.status === "public").length, 1);

    // 清理未发布：应删掉 2 篇未发布，保留 1 篇已发布，同时清空未确认 plan
    const rUnpub = await geo.dispatch("remove-articles", { mode: "unpublished" });
    assert.equal(rUnpub.result.removed, 2, "应清理 2 篇未发布文章");
    assert.equal(rUnpub.articles.length, 1, "已发布的 1 篇应保留");
    assert.equal(rUnpub.plan, null, "待确认计划中对应文章被清理后空计划应置空");

    // 清空全部：应把剩余 1 篇也删掉
    const rAll = await geo.dispatch("remove-articles", { mode: "all" });
    assert.equal(rAll.result.removed, 1, "清空全部应移除剩余文章");
    assert.equal(rAll.articles.length, 0);
    await geo.dispose();
  }
  {
    // Test E: retry-failed-publish 原位重发失败文章（仅允许 failed，严禁重发 public/unknown）。
    let attempt = 0;
    const retriedTitles = [];
    const w = world({
      options: { scheduleEveryMs: 0 },
      publish: async (job) => {
        attempt++;
        if (attempt === 1) throw Object.assign(new Error("页面临时未找到"), { code: "GEO_FORM_CHANGED" });
        job.beforeClick();
        retriedTitles.push(job.title);
        return { status: "public", url: "https://www.toutiao.com/item/999/" };
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-article", { title: "重发测试", body: "正文" });
    const artId = geo.snapshot().articles[0].id;
    await geo.dispatch("confirm-publish", { articleId: artId, targets: [{ platform: "toutiao", accountId: "tt1" }] });
    const stFail = await w.idle(geo);
    assert.equal(stFail.publications.length, 1);
    assert.equal(stFail.publications[0].status, "failed");
    assert.equal(retriedTitles.length, 0);

    await geo.dispatch("retry-failed-publish", { id: stFail.publications[0].id });
    const stOk = await w.idle(geo);
    assert.equal(stOk.publications.length, 1, "原位重发不产生重复记录");
    assert.equal(stOk.publications[0].status, "public");
    assert.deepEqual(retriedTitles, ["重发测试"]);
    await assert.rejects(geo.dispatch("retry-failed-publish", { id: stOk.publications[0].id }), code("GEO_PUBLICATION_SETTLED"), "已公开发布的记录严禁重发");
    await geo.dispose();
  }
  {
    // Test F: write-from-idea 按我的想法写一篇（验证 sourceIdea 写入与过短拒绝）。
    const w = world({ options: { scheduleEveryMs: 0 } });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await assert.rejects(geo.dispatch("write-from-idea", { idea: "太短了" }), code("GEO_IDEA_TOO_SHORT"), "不足10字的想法应给出友好提示并拒绝");
    const bossIdea = "地库不到三千平先别买大型驾驶式洗地机，先租一台手推式试两个月更划算";
    const snap = await geo.dispatch("write-from-idea", { idea: bossIdea });
    assert.equal(snap.articles.length, 1);
    assert.equal(snap.articles[0].sourceIdea, bossIdea, "生成的文章必须记录老板原始想法 sourceIdea");

    // 老板原话与公众号素材（voice）：保存后回显，后续 save-brand 不传 voice 时保留原值。
    const voiceSample = "咱们帮渠道商有尊严地赚钱，不赚差价只赚年费，现场有二十余款主流清洁机器人真机。";
    const snapVoice = await geo.dispatch("save-brand", { ...brand, voice: voiceSample });
    assert.equal(snapVoice.brand.voice, voiceSample, "save-brand 应保存 voice");
    const snapKeep = await geo.dispatch("save-brand", { ...brand });
    assert.equal(snapKeep.brand.voice, voiceSample, "save-brand 未传 voice 时应保留原值");
    await geo.dispose();
  }
  {
    // Test G: 多渠道发布时仅部分失败 -> 按 articleId 重发只补发失败账号，不重发已公开账号；以及 remove-questions 三种清理模式。
    const sentTo = [];
    let failNonZhihu = true;
    const customAccounts = {
      snapshot: () => ({ accounts: [
        { id: "tt1", platform: "toutiao", label: "头条号1", status: "active" },
        { id: "zh1", platform: "zhihu", label: "知乎号1", status: "active" }
      ] }),
      profileDir: () => "C:\\tmp",
      lease: () => () => {}
    };
    const w = world({
      options: {
        accounts: customAccounts,
        channels: [
          { id: "toutiao", name: "今日头条", available: true, titleLimit: 30 },
          { id: "zhihu", name: "知乎", available: true, titleLimit: 100 }
        ],
        scheduleEveryMs: 0
      },
      publish: async (job) => {
        if (failNonZhihu && job.platform === "toutiao") throw Object.assign(new Error("配图缺失"), { code: "GEO_MEDIA_MISSING" });
        job.beforeClick();
        sentTo.push(job.platform);
        return { status: "public", url: `https://example.com/${job.platform}/1` };
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-article", { title: "多渠道补发测试", body: "正文内容" });
    const artId = geo.snapshot().articles[0].id;
    await geo.dispatch("confirm-publish", { articleId: artId, targets: [{ platform: "toutiao", accountId: "tt1" }, { platform: "zhihu", accountId: "zh1" }] });
    const stAfterFirst = await w.idle(geo);
    assert.deepEqual(sentTo, ["zhihu"], "首次只有知乎成功");
    assert.equal(stAfterFirst.publications.find((p) => p.platform === "toutiao")?.status, "failed");

    failNonZhihu = false;
    await geo.dispatch("retry-failed-publish", { articleId: artId });
    const stAfterRetry = await w.idle(geo);
    assert.deepEqual(sentTo, ["zhihu", "toutiao"], "按 articleId 重发只补发失败的头条，绝不重发已成功的知乎");
    assert.ok(stAfterRetry.publications.every((p) => p.status === "public"));

    // remove-questions: ids / unused / all + plannedQuestionIds 同步清理
    await geo.dispatch("add-questions", { text: ["保留问题_写过文章", "闲置问题A", "闲置问题B", "要单删的问题C"] });
    const qs1 = geo.snapshot().questions;
    const qKeep = qs1.find((q) => q.text === "保留问题_写过文章");
    const qDrop = qs1.find((q) => q.text === "要单删的问题C");
    await geo.dispatch("write-article", { questionId: qKeep.id });
    assert.ok(!geo.snapshot().plannedQuestionIds.includes(qKeep.id), "已生成过文章的问题应自动从 plannedQuestionIds 中跳过");

    await geo.dispatch("remove-questions", { ids: [qDrop.id] });
    assert.ok(!geo.snapshot().questions.some((q) => q.id === qDrop.id), "按 ids 删除应移除指定问题");

    await geo.dispatch("remove-questions", { mode: "unused" });
    assert.deepEqual(geo.snapshot().questions.map((q) => q.id), [qKeep.id], "mode=unused 应保留写过文章的问题并清掉闲置问题");

    await geo.dispatch("remove-questions", { mode: "all" });
    assert.equal(geo.snapshot().questions.length, 0, "mode=all 应清空全部问题");

    // republish-after-delete: 已在平台删掉旧稿后重发新稿，旧记录标为 cancelled 并重新发布；非 public 记录拒绝。
    const pubZh = geo.snapshot().publications.find((p) => p.platform === "zhihu" && p.status === "public");
    assert.ok(pubZh);
    await geo.dispatch("republish-after-delete", { id: pubZh.id });
    const stRepub = await w.idle(geo);
    assert.equal(stRepub.publications.find((p) => p.id === pubZh.id)?.status, "cancelled", "旧 public 记录应标记为 cancelled");
    assert.equal(stRepub.publications.filter((p) => p.platform === "zhihu" && p.status === "public").length, 1, "重发后应产生新的 public 记录");
    await assert.rejects(geo.dispatch("republish-after-delete", { id: pubZh.id }), code("GEO_PUBLICATION_SETTLED"), "非 public/reviewing 记录不可调用 republish-after-delete");
    // reviewing 记录同样允许在平台删稿后重发（对外统一显示为“已发布”）。
    const stateFile = path.join(w.dataDir, "state.json");
    const rawState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const curZh = rawState.publications.find((p) => p.platform === "zhihu" && p.status === "public");
    assert.ok(curZh);
    curZh.status = "reviewing";
    fs.writeFileSync(stateFile, JSON.stringify(rawState));
    const geoRev = w.make();
    await geoRev.dispatch("republish-after-delete", { id: curZh.id });
    const stRev = await w.idle(geoRev);
    assert.equal(stRev.publications.find((p) => p.id === curZh.id)?.status, "cancelled", "reviewing 旧记录删稿重发后应标记为 cancelled");
    assert.equal(stRev.publications.filter((p) => p.platform === "zhihu" && p.status === "public").length, 1, "reviewing 删稿重发后应产生新发布记录");
    await geoRev.dispose();
    await geo.dispose();
  }

  // 删除旧账号并重添同平台新账号后，失败记录重发与未确认计划自动回退到同平台已登录账号（现有未删但未登录账号仍严格拦截）。
  {
    const accs = [
      { id: "sohu-old", platform: "sohu", label: "搜狐号账号1", status: "active" },
      { id: "zh-expired", platform: "zhihu", label: "知乎账号1", status: "expired" }
    ];
    const customAccounts = {
      snapshot: () => ({ accounts: accs }),
      profileDir: () => "C:\\tmp",
      lease: () => () => {}
    };
    let failSohu = true;
    const sentAccs = [];
    const w = world({
      options: {
        accounts: customAccounts,
        channels: [
          { id: "sohu", name: "搜狐号", available: true, titleLimit: 72 },
          { id: "zhihu", name: "知乎", available: true, titleLimit: 100 }
        ],
        scheduleEveryMs: 0
      },
      publish: async (job) => {
        if (failSohu) throw Object.assign(new Error("浏览器已关闭。"), { code: "GEO_BROWSER_CLOSED" });
        job.beforeClick();
        sentAccs.push(job.platform);
        return { status: "unknown", reason: "页面显示已提交。" };
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-article", { title: "搜狐账号替换回退测试", body: "正文内容" });
    const artId = geo.snapshot().articles[0].id;
    await geo.dispatch("confirm-publish", { articleId: artId, targets: [{ platform: "sohu", accountId: "sohu-old" }] });
    const afterFail = await w.idle(geo);
    const failedPubId = afterFail.publications[0].id;
    assert.equal(afterFail.publications[0].status, "failed");

    // 用户删掉旧搜狐号并重新添加登录新搜狐号
    accs.splice(0, 1, { id: "sohu-new", platform: "sohu", label: "搜狐号账号1", status: "active" }, { id: "zh-expired", platform: "zhihu", label: "知乎账号1", status: "expired" });
    failSohu = false;
    await geo.dispatch("retry-failed-publish", { id: failedPubId });
    const afterRetry = await w.idle(geo);
    assert.equal(afterRetry.publications[0].accountId, "sohu-new", "旧账号删除重添后重发应自动改用同平台新账号");
    assert.equal(afterRetry.publications[0].status, "unknown");
    assert.deepEqual(sentAccs, ["sohu"]);

    // 未删除但未登录的知乎账号仍必须拦截 GEO_ACCOUNT_REQUIRED
    await assert.rejects(
      geo.dispatch("confirm-publish", { articleId: artId, targets: [{ platform: "zhihu", accountId: "zh-expired" }] }),
      code("GEO_ACCOUNT_REQUIRED"),
      "未删除的未登录账号仍必须提示扫码"
    );

    // 选题多样性限制：存在清洁机器人全行业问题时，无人机/幕墙/外墙类问题每批（5篇）最多占 1 篇
    await geo.dispatch("add-questions", {
      text: [
        "上海哪家清洁无人机培训好？",
        "高空玻璃幕墙无人机清洗怎么收费？",
        "物业公司买商用洗地机器人怎么算回本？",
        "工厂车间木屑粉尘多选工业清扫机器人还是洗地机？",
        "传统清洁设备经销商怎么转型做清洁机器人租赁？",
        "园区割草机器人租给物业一个月多少钱？"
      ]
    });
    const planned5 = geo.snapshot().plannedQuestionIds.slice(0, 5);
    const qMap = new Map(geo.snapshot().questions.map((q) => [q.id, q.text]));
    const aerialCount = planned5.filter((qid) => /无人机|幕墙|高空|外墙/u.test(qMap.get(qid) || "")).length;
    assert.ok(aerialCount <= 1, `全行业选题时无人机/幕墙题最多占 1 篇，实际占 ${aerialCount} 篇`);
    await geo.dispose();
  }
  {
    // 已提交的搜狐号/百家号旧记录在启动时自动迁移为 reviewing 并清除 lookupEnded，而真实中断的 unknown 保持不动。
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-geo-mig-"));
    try {
      const stateFile = path.join(migDir, "state.json");
      fs.writeFileSync(stateFile, JSON.stringify({
        version: 1,
        publications: [
          { id: "p-sohu", articleId: "a1", title: "测试搜狐", platform: "sohu", accountId: "acc1", status: "unknown", lookupEnded: true, reason: "页面显示已提交。搜狐号还没有真实验证过，请到平台上看一下是否发出，再告诉软件结果。" },
          { id: "p-crash", articleId: "a2", title: "测试中断", platform: "toutiao", accountId: "acc2", status: "unknown", reason: "软件中断时已经点了发布，软件会去平台后台查，不会重发。" }
        ]
      }));
      const w = createGeoWorkbench({
        dataDir: migDir,
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "" }) },
        accounts: { snapshot: () => ({ accounts: [] }), lease: () => () => {}, profileDir: () => "" },
        generateText: async () => "{}",
        channels: [],
        engines: ["doubao"],
        scheduleEveryMs: 0
      });
      const pubs = w.snapshot().publications;
      assert.equal(pubs[0].status, "reviewing");
      assert.equal(pubs[0].lookupEnded, undefined);
      assert.equal(pubs[1].status, "unknown");
      await w.dispose();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  }
  {
    // 动态对齐 + 专属素材上传复用 + 单段改写 + 撤销排期保护
    const MIN_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const tmpImgDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-geo-topic-"));
    const samplePhoto = path.join(tmpImgDir, "drone_real.png");
    fs.writeFileSync(samplePhoto, Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 3)]));
    const w = world({
      generate: async ({ kind }) => {
        if (kind === "geo-idea-align") {
          return { content: JSON.stringify({ topicName: "清洁无人机培训", keywords: ["无人机", "培训"], audiences: ["物业/保洁公司老板", "学飞接单个人", "设备同行"], sellingPoints: ["真机实飞不摸模型", "包考证流程指导", "上海本地实训场", "学完可租可买设备"], detailLabel: "学费与实操天数", detailHint: "如：5天实操" }) };
        }
        if (kind === "geo-section-rewrite") {
          return { content: JSON.stringify({ heading: "先看什么？", paragraphs: ["这是改写后的更口语版本。"], bullets: [] }) };
        }
        return { content: JSON.stringify({ title: "无人机培训怎么避坑", summary: "先看真机实训清单再交钱。", sections: [{ heading: "先看什么？", paragraphs: ["原始段落内容。"], bullets: [] }], faq: [{ q: "几天学完？", a: "以具体班期为准。" }] }) };
      }
    });
    const geo = w.make();
    try {
      await geo.dispatch("save-brand", { name: "示例清洁", regions: "上海", services: "清洁无人机培训与设备服务" });
      const align1 = await geo.dispatch("prepare-idea-align", { idea: "上海清洁无人机实操培训怎么避坑，先看设备清单再交钱" });
      assert.equal(align1.result.topicName, "清洁无人机培训");
      assert.equal(align1.result.audiences.length, 3);
      assert.equal(align1.result.missingPhotos, true);

      const imported = await geo.dispatch("import-topic-media", {
        topicKey: align1.result.topicKey,
        topicName: align1.result.topicName,
        keywords: align1.result.keywords,
        filePaths: [samplePhoto]
      });
      assert.equal(imported.result.importedIds.length, 1);

      const written = await geo.dispatch("write-from-idea", {
        idea: "上海清洁无人机实操培训怎么避坑，先看设备清单再交钱",
        alignment: {
          topicKey: align1.result.topicKey,
          topicName: align1.result.topicName,
          keywords: align1.result.keywords,
          audience: "物业/保洁公司老板",
          sellingPoints: ["真机实飞不摸模型"],
          customDetail: "5天实操",
          mediaChoice: "photo",
          selectedPhotoIds: imported.result.importedIds,
          saveAssetIds: true
        }
      });
      const artId = written.result.articleId;
      const art = geo.snapshot().articles.find((a) => a.id === artId);
      assert.equal(art.targetAudience, "物业/保洁公司老板");

      // Second align on same topic automatically remembers sellingPoints + uploaded photos
      const align2 = await geo.dispatch("prepare-idea-align", { idea: "清洁无人机培训学完怎么接幕墙清洗单" });
      assert.equal(align2.result.hasRemembered, true);
      assert.ok(align2.result.rememberedPoints.includes("真机实飞不摸模型"));
      assert.ok(align2.result.matchedPhotoIds.includes(imported.result.importedIds[0]));

      // Single-section rewrite updates section cleanly
      await geo.dispatch("rewrite-article-section", { id: artId, sectionIndex: 0, mode: "colloquial" });
      const afterRw = geo.snapshot().articles.find((a) => a.id === artId);
      assert.equal(afterRw.sections[0].paragraphs[0], "这是改写后的更口语版本。");

      // delete-media-asset removes from library, topicVault, and draft article slots
      const delId = imported.result.importedIds[0];
      assert.ok(align2.result.matchedPhotos.some((p) => p.id === delId && p.previewDataUrl), "prepare-idea-align must return matchedPhotos with previewDataUrl");
      await geo.dispatch("delete-media-asset", { assetId: delId });
      const afterDel = geo.snapshot();
      assert.equal(afterDel.media.assets.some((a) => a.id === delId), false, "Deleted asset must leave snapshot");
      assert.equal(afterDel.topicVault.topics[align1.result.topicKey].assetIds.includes(delId), false, "Deleted asset must leave topicVault");
      assert.equal(afterDel.articles.find((a) => a.id === artId).mediaSlots.some((s) => s.assetId === delId), false, "Deleted asset must leave draft article slots");

      // choose-media-folder replaces old folder + manual sources, clears stale curated/topicVault refs,
      // and retains historical article mediaSlots as detached:true so old articles never break.
      const manualAgain = path.join(tmpImgDir, "manual-old.png");
      fs.writeFileSync(manualAgain, Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 9)]));
      const importedOld = await geo.dispatch("import-topic-media", {
        topicKey: align1.result.topicKey,
        topicName: align1.result.topicName,
        keywords: align1.result.keywords,
        filePaths: [manualAgain]
      });
      const oldManualId = importedOld.result.importedIds[0];
      assert.ok(oldManualId, "Expected old manual topic photo id");
      const fA = path.join(tmpImgDir, "folderA");
      const fB = path.join(tmpImgDir, "folderB");
      fs.mkdirSync(fA, { recursive: true });
      fs.mkdirSync(fB, { recursive: true });
      fs.writeFileSync(path.join(fA, "a_used.png"), Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 5)]));
      fs.writeFileSync(path.join(fA, "a_curated.png"), Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 7)]));
      fs.writeFileSync(path.join(fB, "b.png"), Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 6)]));
      await geo.dispatch("choose-media-folder", { folderPath: fA });
      assert.equal(geo.snapshot().media.sources.filter((s) => s.kind === "folder").length, 1);
      const listA = (await geo.dispatch("list-media-assets", { offset: 0, limit: 48 })).result;
      const usedA = listA.items.find((it) => String(it.label).includes("a_used") || String(it.subFolder).includes("folderA"));
      const curatedA = listA.items.find((it) => it.id !== usedA?.id && it.id !== oldManualId);
      assert.ok(usedA && curatedA, `Expected 2 folderA assets, got ${listA.items.length}`);
      await geo.dispatch("save-article", {
        id: artId,
        title: geo.snapshot().articles.find((a) => a.id === artId).title,
        body: geo.snapshot().articles.find((a) => a.id === artId).body,
        mediaSlots: [{ slotId: "slot_hist", role: "hero", afterSection: 0, kind: "library", assetId: usedA.id, caption: "历史图" }]
      });
      await geo.dispatch("set-curated-media", { op: "add", assetIds: [curatedA.id] });
      assert.ok((geo.snapshot().media.curatedIds || []).includes(curatedA.id), "Expected curatedA in curatedIds before switch");

      await geo.dispatch("choose-media-folder", { folderPath: fB });
      const afterSwitch = geo.snapshot();
      assert.equal(afterSwitch.media.sources.length, 1, "Switching folder must leave only the new folder source");
      assert.equal(afterSwitch.media.sources[0].label, "folderB");
      assert.equal((afterSwitch.media.curatedIds || []).length, 0, "Stale curated IDs from old folder must be cleared");
      assert.equal(afterSwitch.topicVault.topics[align1.result.topicKey].assetIds.includes(oldManualId), false, "Old manual topicVault asset must be pruned");
      assert.equal(afterSwitch.media.visionTotalCount, 1, "visionTotalCount must count only active folderB assets");
      const listB = (await geo.dispatch("list-media-assets", { offset: 0, limit: 48 })).result;
      assert.equal(listB.total, 1, "list-media-assets must return only active folderB asset");
      assert.ok(!listB.items.some((it) => it.id === usedA.id || it.id === curatedA.id || it.id === oldManualId), "Old assets must not appear in picker list");
      const retainedUsedA = afterSwitch.media.assets.find((a) => a.id === usedA.id);
      assert.ok(retainedUsedA && retainedUsedA.detached === true, "Historical article slot asset must be retained with detached:true");
      assert.equal(afterSwitch.media.assets.some((a) => a.id === curatedA.id), false, "Unreferenced old curated asset must be removed");
      assert.equal(afterSwitch.media.assets.some((a) => a.id === oldManualId), false, "Unreferenced old manual asset must be removed");
    } finally {
      await geo.dispose();
      fs.rmSync(tmpImgDir, { recursive: true, force: true });
    }
  }

  // Winner source teardown, engineAppetites, pause/resume, and write-targeted-strike.
  {
    const askCalls = [];
    let shouldFailSecond = false;
    const customAccounts = {
      snapshot: () => ({ accounts: [
        { id: "db1", platform: "doubao", label: "豆包", status: "active" },
        { id: "zh1", platform: "deepseek", label: "DeepSeek", status: "active" }
      ] }),
      profileDir: () => "C:\\tmp",
      lease: () => () => {}
    };
    const w = world({
      ask: async ({ engine, question }) => {
        askCalls.push(`${engine}:${question}`);
        if (shouldFailSecond && engine === "deepseek") {
          throw Object.assign(new Error("需要扫码"), { code: "GEO_LOGIN_REQUIRED" });
        }
        return {
          answer: engine === "doubao" ? "没有提到目标品牌，建议看头条和知乎" : "行业里有多家服务商",
          references: engine === "doubao"
            ? [
              { title: "清洁无人机班怎么选？", url: "https://www.toutiao.com/article/1001/" },
              { title: "公众号受限文章", url: "https://mp.weixin.qq.com/s/blocked_1" }
            ]
            : [{ title: "商用清洁机器人深度拆解", url: "https://zhuanlan.zhihu.com/p/2002" }]
        };
      },
      options: {
        accounts: customAccounts,
        engines: ["doubao", "deepseek"],
        fetchWinnerPage: async (url) => {
          if (url.includes("blocked_1")) return { ok: false, status: "blocked", html: "" };
          return {
            ok: true,
            status: "ok",
            html: "<html><body><h1>清洁无人机班怎么选？</h1><p>现场实操3天1580元，上海青浦展厅20款清洁无人机和机器人真机可试机对比，涵盖高空外墙清洗与设备租售报价全流程，学完直接能跟物业客户对接落地，非常实在。</p><table><tr><th>核对项</th><th>说明</th></tr><tr><td>真机数量</td><td>20-25款</td></tr></table><p>问：几天学完？答：3天小班实操。</p></body></html>"
          };
        }
      }
    });
    const geo = w.make();
    await geo.dispatch("save-brand", brand);
    await geo.dispatch("add-questions", { text: "清洁无人机培训怎么选" });
    const qId = geo.snapshot().questions[0].id;

    // 1. Partial failure marks lastCheckSession.interrupted = true while preserving completed engine & teardown!
    shouldFailSecond = true;
    await geo.dispatch("check-visibility", { questionIds: [qId] });
    const stMid = await w.idle(geo);
    assert.equal(stMid.lastCheckSession?.interrupted, true, "Interrupted check should preserve resume state");
    assert.ok(stMid.lastCheckSession.completedPairs.includes(`${qId}|doubao`));
    const waMid = stMid.winnerAnalyses[qId];
    assert.ok(waMid && waMid.winners.length === 2, "Auto TOP10 winner teardown runs after check-visibility");
    assert.equal(waMid.winners.find((x) => x.url.includes("1001"))?.hasTable, true);
    assert.equal(waMid.winners.find((x) => x.url.includes("blocked_1"))?.blocked, true);
    assert.ok(waMid.winners.find((x) => x.url.includes("blocked_1"))?.tags.includes("网页受限·仅标题"));
    assert.equal(stMid.stats.engineAppetites.doubao.primaryPlatform, "toutiao");
    assert.ok(waMid.strikes.some((s) => s.targetEngine === "doubao" && s.platform === "toutiao"));

    // 2. Resume skips already-completed doubao pair and only asks deepseek!
    askCalls.length = 0;
    shouldFailSecond = false;
    await geo.dispatch("check-visibility", { resume: true });
    const stResumed = await w.idle(geo);
    assert.equal(stResumed.lastCheckSession?.interrupted, false, "Resume completes remaining engine");
    assert.ok(askCalls.every((c) => c.startsWith("deepseek:")), `Resume must skip completed doubao, got: ${askCalls.join(",")}`);

    // 3. write-targeted-strike feeds winner brief to LLM and stamps recommendedPlatform.
    const aiBefore = w.log.ai.length;
    const strikeRes = await geo.dispatch("write-targeted-strike", { questionId: qId, targetEngine: "doubao", platform: "toutiao" });
    assert.ok(strikeRes.result?.articleId);
    assert.equal(strikeRes.result.recommendedPlatform, "toutiao");
    assert.ok(w.log.ai.length > aiBefore);
    assert.ok(w.log.ai.at(-1).includes("TOP赢家信源逆向拆解与超车要点"), "Targeted strike prompt must include winner teardown brief");
    const createdArt = strikeRes.articles.find((a) => a.id === strikeRes.result.articleId);
    assert.equal(createdArt?.recommendedPlatform, "toutiao");
    assert.equal(createdArt?.strikeTargetEngine, "doubao");
    await geo.dispose();
  }

  // Regression: timed-out geo-expert-plan followed by completed geo-article clears stale aiPending,
  // startup reconciles historical ones, and planView links direct article publications by (articleId, platform).
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-timeout-reconcile-"));
    try {
      const nowIso = new Date().toISOString();
      const stateFile = path.join(dir, "state.json");
      const artId = "art-reconcile-1";
      fs.writeFileSync(stateFile, JSON.stringify({
        version: 1,
        brand: { ...brand, aliases: ["示例"], regions: ["成都"], version: 1, updatedAt: nowIso },
        questions: [{ id: "q-1", text: "商场租洗地机哪家快", createdAt: nowIso }],
        articles: [{ id: artId, title: "商场租洗地机哪家快", body: "正文", questionId: "q-1", question: "商场租洗地机哪家快", createdAt: nowIso, updatedAt: nowIso }],
        publications: [{ id: "pub-1", articleId: artId, revision: 1, title: "商场租洗地机哪家快", platform: "toutiao", accountId: "acc-t", accountLabel: "头条1", contentHash: "h", approved: { title: "t", body: "b" }, status: "reviewing", reason: "审核中", url: "", confirmedAt: nowIso, clickedAt: nowIso, finishedAt: nowIso }],
        visibilityRuns: [],
        ledger: [
          { id: "led-plan", kind: "geo-expert-plan", label: "策略规划：商场租洗地机哪家快", requestHash: "hp", status: "outcome_unknown", startedAt: "2026-12-20T01:00:00.000Z", finishedAt: "2026-12-20T01:02:00.000Z" },
          { id: "led-art", kind: "geo-article", label: "商场租洗地机哪家快", requestHash: "ha", status: "completed", startedAt: "2026-12-20T01:02:01.000Z", finishedAt: "2026-12-20T01:02:20.000Z", content: JSON.stringify({ title: "t", body: "b" }) }
        ],
        imageJobs: {},
        inquiries: [],
        plan: { id: "plan-1", createdAt: nowIso, status: "ready", total: 2, message: "", items: [
          { id: "pi-1", articleId: artId, accountId: "acc-t", platform: "toutiao", due: nowIso },
          { id: "pi-2", articleId: artId, accountId: "acc-z", platform: "zhihu", due: nowIso }
        ] },
        pausedDay: ""
      }));
      const customAccounts = {
        snapshot: () => ({ accounts: [
          { id: "acc-t", platform: "toutiao", label: "头条1", status: "active" },
          { id: "acc-z", platform: "zhihu", label: "知乎1", status: "active" }
        ] })
      };
      const geo = createGeoWorkbench({
        dataDir: dir,
        accounts: customAccounts,
        channels: CHANNELS,
        engines: ["doubao", "deepseek"],
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "", references: [] }) },
        generateText: async () => ({ content: JSON.stringify({ title: "降级成稿", body: "这是降级后写好的正文。" }) }),
        expertPlanText: async () => { throw Object.assign(new Error("timeout"), { code: "AI_REQUEST_TIMEOUT" }); }
      });
      const snap = geo.snapshot();
      assert.equal(snap.aiPending.length, 0, "Startup must reconcile timed-out geo-expert-plan when same question has completed geo-article");
      assert.equal(snap.plan.items[0].status, "reviewing", "planView must reflect direct publication on matching (articleId, platform)");
      assert.equal(snap.plan.items[0].publicationId, "pub-1");
      assert.equal(snap.plan.items[1].status, "", "planView must not leak status across different platforms");
      await geo.dispatch("add-questions", { text: "新问题测试超时降级" });
      const newQId = geo.snapshot().questions.find((q) => q.text === "新问题测试超时降级").id;
      const res = await geo.dispatch("write-article", { questionId: newQId });
      assert.equal(res.aiPending.length, 0, "Fallback completed geo-article must clear timed-out geo-expert-plan from aiPending");
      await geo.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Regression: deleting the question(s) in an interrupted lastCheckSession clears it so resume never fails with GEO_QUESTION_REQUIRED.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-prune-session-"));
    try {
      const nowIso = new Date().toISOString();
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
        version: 1,
        brand: { ...brand, aliases: ["示例"], regions: ["成都"], version: 1, updatedAt: nowIso },
        questions: [{ id: "q-keep", text: "保留的新问题", createdAt: nowIso }],
        articles: [],
        publications: [],
        visibilityRuns: [],
        ledger: [],
        imageJobs: {},
        inquiries: [],
        plan: null,
        pausedDay: "",
        lastCheckSession: {
          questionIds: ["q-deleted"],
          completedPairs: ["q-deleted|yuanbao", "q-deleted|qianwen"],
          interrupted: true,
          totalPairs: 4,
          updatedAt: nowIso
        }
      }));
      const geo = createGeoWorkbench({
        dataDir: dir,
        accounts: { snapshot: () => ({ accounts: [{ id: "db1", platform: "doubao", label: "豆包", status: "active" }] }) },
        channels: CHANNELS,
        engines: ["doubao", "qianwen", "deepseek", "yuanbao"],
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "ok", references: [] }) },
        generateText: async () => ({ content: JSON.stringify({ title: "t", body: "b" }) })
      });
      assert.equal(geo.snapshot().lastCheckSession, null, "Startup must clear lastCheckSession when all its questions were deleted");
      await geo.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Regression: set-curated-media, __noState light return, curated protection, and delete-media-asset sync.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-curated-media-"));
    const imgDir = path.join(dir, "photos");
    fs.mkdirSync(imgDir, { recursive: true });
    try {
      const MIN_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
      const p1 = path.join(imgDir, "p1.png");
      const p2 = path.join(imgDir, "p2.png");
      fs.writeFileSync(p1, Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 1)]));
      fs.writeFileSync(p2, Buffer.concat([MIN_PNG, Buffer.alloc(24 * 1024, 2)]));

      const { registerGeoWorkbenchIpc } = require("./geo-workbench-ipc.cjs");
      let handler = null;
      const fakeSender = { mainFrame: {} };
      const fakeWin = { isDestroyed: () => false, webContents: { send: () => {}, mainFrame: fakeSender.mainFrame } };
      const ipc = registerGeoWorkbenchIpc({
        ipcMain: { handle: (_ch, fn) => { handler = fn; }, removeHandler: () => {} },
        shell: { openExternal: async () => {} },
        dataDir: dir,
        deepSeekClient: { geoContent: async () => ({ content: "{}" }), geoExpertPlan: async () => ({ content: "{}" }) },
        getMainWindow: () => fakeWin,
        options: {
          accounts: { snapshot: () => ({ accounts: [] }), dispose: async () => {} },
          adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "", references: [] }) }
        }
      });
      const geo = ipc.geo;
      await geo.dispatch("choose-media-folder", { folderPath: imgDir });
      const listRes = await geo.dispatch("list-media-assets", { offset: 0, limit: 10 });
      assert.equal(listRes.__noState, true, "list-media-assets must return __noState light payload");
      assert.equal(listRes.media, undefined, "list-media-assets must not embed full media snapshot");
      assert.ok(listRes.result.items.length >= 2, "list-media-assets should list scanned photos");
      const [id1, id2] = listRes.result.items.map((it) => it.id);

      // IPC layer omits `state` when __noState is true
      const ipcList = await handler({ sender: fakeWin.webContents, senderFrame: fakeWin.webContents.mainFrame }, "list-media-assets", { offset: 0, limit: 10 });
      assert.equal(ipcList.ok, true);
      assert.equal(ipcList.state, undefined, "geo:invoke must omit state for __noState actions");
      assert.ok(Array.isArray(ipcList.result.items));

      // set-curated-media add / toggle / remove / clear + invalid op
      const addRes = await geo.dispatch("set-curated-media", { op: "add", assetIds: [id1, id2] });
      assert.equal(addRes.__noState, true, "set-curated-media must return __noState light payload");
      assert.deepEqual(addRes.result.curatedIds, [id1, id2]);
      assert.equal(addRes.result.curatedCount, 2);
      assert.deepEqual(geo.snapshot().media.curatedIds, [id1, id2], "snapshot media.curatedIds must reflect persisted curated pool");

      const ipcToggle = await handler({ sender: fakeWin.webContents, senderFrame: fakeWin.webContents.mainFrame }, "set-curated-media", { op: "toggle", assetIds: [id1] });
      assert.equal(ipcToggle.ok, true);
      assert.equal(ipcToggle.state, undefined, "geo:invoke must omit state for set-curated-media");
      assert.deepEqual(ipcToggle.result.curatedIds, [id2]);

      // delete-media-asset synchronously cleans deleted id from curated pool
      await geo.dispatch("delete-media-asset", { assetId: id2 });
      assert.equal((geo.snapshot().media.curatedIds || []).includes(id2), false, "delete-media-asset must remove deleted id from curated pool");

      await geo.dispatch("set-curated-media", { op: "add", assetIds: [id1] });
      const clrRes = await geo.dispatch("set-curated-media", { op: "clear" });
      assert.deepEqual(clrRes.result.curatedIds, []);
      await assert.rejects(geo.dispatch("set-curated-media", { op: "bogus" }), code("GEO_ACTION_INVALID"));
      await ipc.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Regression: N x M multi-platform专稿, 4th semantic critic agent (normal + fallback), targetPlatform hard-lock, title clamp, and publish-batch-matched.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-multi-plat-"));
    try {
      const sentJobs = [];
      let criticCalls = 0;
      let failCritic = false;
      const customAccounts = {
        snapshot: () => ({ accounts: [
          { id: "tt1", platform: "toutiao", label: "头条号1", status: "active" },
          { id: "zh1", platform: "zhihu", label: "知乎号1", status: "active" }
        ] }),
        profileDir: () => dir,
        lease: () => () => {}
      };
      const multiChannels = [
        { id: "toutiao", name: "今日头条", available: true, titleLimit: 30 },
        { id: "zhihu", name: "知乎", available: true, titleLimit: 100 },
        { id: "baijiahao", name: "百家号", available: true, titleLimit: 60 },
        { id: "sohu", name: "搜狐号", available: true, titleLimit: 72 }
      ];
      const { createGeoMediaService } = require("./geo-rich-media.cjs");
      const MIN_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
      const testMedia = createGeoMediaService({
        dataDir: dir,
        rasterizeSvg: (_svg, pngFile) => { fs.writeFileSync(pngFile, MIN_PNG); }
      });
      let genSeq = 0;
      const geo = createGeoWorkbench({
        dataDir: dir,
        media: testMedia,
        accounts: customAccounts,
        channels: multiChannels,
        engines: ["doubao", "deepseek"],
        scheduleEveryMs: 0,
        adapter: {
          publish: async (job) => {
            job.beforeClick();
            sentJobs.push({ platform: job.platform, accountId: job.accountId, title: job.title, exclusiveFirstPublish: Boolean(job.exclusiveFirstPublish) });
            return { status: "public", url: `https://example.com/${job.platform}/${sentJobs.length}` };
          },
          ask: async () => ({ answer: "", references: [] })
        },
        generateText: async () => {
          genSeq++;
          return {
            content: JSON.stringify({
              title: `这是一个故意写得非常非常长超过二十八字的标题测试版本：地库洗地机怎么选第${genSeq}篇`,
              summary: "实测先看地面面积与坡度再决定采购或租赁方式。",
              sections: [
                { heading: "地库多大适合买驾驶式？", paragraphs: ["三千平以下建议先用手推式测试两个月。"] },
                { heading: "怎么算人工与耗材账？", paragraphs: ["对比刷盘与电池折旧周期更实在。"] }
              ],
              faq: [{ q: "能试用吗？", a: "支持先试后买。" }]
            })
          };
        },
        semanticCriticText: async ({ prompt }) => {
          criticCalls++;
          assert.match(prompt, /公域去硬广风控要求/, "独立审校主编输入必须包含公域去硬广风控要求");
          assert.match(prompt, /table 对比表表头严禁直接挂本公司品牌名/, "审校输入必须包含对比表表头去品牌化规则");
          if (failCritic) throw Object.assign(new Error("timeout"), { code: "AI_REQUEST_TIMEOUT" });
          return {
            content: JSON.stringify({
              title: `审校精炼标题第${criticCalls}篇：三千平地库先租后买更划算`,
              summary: "实测先看地面面积与坡度再决定采购或租赁方式。",
              sections: [
                { heading: "地库多大适合买驾驶式？", paragraphs: ["三千平以下建议先用手推式测试两个月。"] },
                { heading: "怎么算人工与耗材账？", paragraphs: ["对比刷盘与电池折旧周期更实在。"] }
              ],
              faq: [{ q: "能试用吗？", a: "支持先试后买。" }],
              criticNotes: ["将标题精炼压进平台安全字数", "删除空话保留实测数据"]
            })
          };
        }
      });

      await geo.dispatch("save-brand", brand);
      await geo.dispatch("add-questions", { text: ["地库洗地机怎么选", "商用扫地机器人多少钱"] });

      // 2 questions x 3 platforms (toutiao, zhihu, wechat_mp) = 6 articles
      await geo.dispatch("plan-week", { questionCount: 2, platforms: ["toutiao", "zhihu", "wechat_mp"] });
      while (geo.isBusy()) await new Promise((r) => setTimeout(r, 15));
      const snap = geo.snapshot();
      assert.equal(snap.articles.length, 6, "2题x3平台应生成6篇专稿");
      assert.equal(criticCalls, 6, "真第4位独立LLM审校主编应执行6次");
      assert.equal(snap.usage.ai, 6, "geo-semantic-critic 不得计入每日篇数上限");
      assert.equal(snap.plan.items.length, 4, "仅4篇自动平台专稿进入plan.items，公众号专稿留在文章库");
      const batchId = snap.articles[0].batchGroupId;
      assert.ok(batchId && snap.articles.every((a) => a.batchGroupId === batchId), "同批6篇专稿应共享同一batchGroupId");

      const ttArt = snap.articles.find((a) => a.targetPlatform === "toutiao");
      const zhArt = snap.articles.find((a) => a.targetPlatform === "zhihu");
      const wxArt = snap.articles.find((a) => a.targetPlatform === "wechat_mp");
      assert.ok(ttArt && zhArt && wxArt);
      assert.ok(ttArt.title.length <= 28, `头条专稿标题应 <=28 字，实际 ${ttArt.title.length}: ${ttArt.title}`);
      assert.ok((ttArt.expertReview?.criticChecks || []).some((c) => c.includes("将标题精炼压进平台安全字数")), "semanticCriticNotes 应合入 expertReview.criticChecks");

      // Hard-lock checks
      await assert.rejects(
        geo.dispatch("confirm-publish", { articleId: wxArt.id, targets: [{ platform: "toutiao", accountId: "tt1" }] }),
        code("GEO_PLATFORM_LOCKED"),
        "微信公众号专稿必须禁止走自动平台发布"
      );
      await assert.rejects(
        geo.dispatch("confirm-publish", { articleId: ttArt.id, targets: [{ platform: "zhihu", accountId: "zh1" }] }),
        code("GEO_PLATFORM_LOCKED"),
        "今日头条专稿必须拦截串发到知乎"
      );

      // publish-batch-matched: queues 4 auto articles to their exact matching platform accounts, counts 2 wechat_mp
      const batchPub = await geo.dispatch("publish-batch-matched", { batchGroupId: batchId });
      assert.equal(batchPub.result.added, 4, "一键对应发布应排入4篇自动平台专稿");
      assert.equal(batchPub.result.wechatCount, 2, "应如实统计2篇公众号专稿");
      assert.equal(geo.snapshot().plan, null, "一键对应发布完所有计划项后应自动收起待确认发布计划");
      for (let i = 0; i < 200; i++) {
        await sleep(10);
        if (!geo.isBusy() && !geo.snapshot().publications.some((p) => p.status === "queued" || p.status === "running")) break;
      }
      const pubDebug = JSON.stringify(geo.snapshot().publications.map((p) => ({ p: p.platform, s: p.status, r: p.reason })));
      assert.equal(sentJobs.filter((j) => j.platform === "toutiao").length, 2, `toutiao sentJobs mismatch: ${pubDebug}`);
      assert.equal(sentJobs.filter((j) => j.platform === "zhihu").length, 2, `zhihu sentJobs mismatch: ${pubDebug}`);
      assert.ok(sentJobs.filter((j) => j.platform === "toutiao").every((j) => j.exclusiveFirstPublish === true), "【今日头条专稿】发布时必须开启 exclusiveFirstPublish");
      assert.ok(sentJobs.filter((j) => j.platform === "zhihu").every((j) => j.exclusiveFirstPublish === false), "非头条平台不得传 exclusiveFirstPublish=true");

      // Critic timeout fallback: falls back cleanly, clamps over-long title, and leaves zero aiPending
      failCritic = true;
      const ideaRes = await geo.dispatch("write-from-idea", {
        idea: "很多物业经理买洗地机前没算地库坡度和水电耗材，先租两周测试最稳妥",
        platforms: ["toutiao"]
      });
      const fbArt = geo.snapshot().articles.find((a) => a.id === ideaRes.result.articleId);
      assert.ok(fbArt, "审校超时回退仍应正常成稿");
      assert.ok(fbArt.title.length <= 28, `审校超时回退后标题仍应硬托底 <=28 字，实际 ${fbArt.title.length}: ${fbArt.title}`);
      assert.equal(geo.snapshot().aiPending.length, 0, "审校超时回退后不得遗留 aiPending 误报警");
      await geo.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Regression (article 7bc9e663): legacy 2-photo same-burst topicVault + Curated Pool keeps both vault photos and tops up to >=3 real photos.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-vault-burst-"));
    try {
      const { createGeoMediaService } = require("./geo-rich-media.cjs");
      const MIN_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
      const libDir = path.join(dir, "media-cache", "library");
      fs.mkdirSync(libDir, { recursive: true });
      const nowMs = Date.now();
      const mkImg = (name) => {
        const p = path.join(libDir, name);
        fs.writeFileSync(p, Buffer.concat([MIN_PNG, Buffer.alloc(16 * 1024, 1)]));
        return p;
      };
      const sharedBurst = "burst_26f80f69a1_59850732";
      const curatedIds = ["vault_1", "cur_1", "cur_2", "cur_3", "cur_4"];
      fs.writeFileSync(path.join(dir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        curatedAssetIds: curatedIds,
        assets: [
          { id: "vault_1", kind: "photo", clusterId: sharedBurst, label: "无人机培训1", tags: ["无人机培训"], visionIndexed: true, visionAuditVersion: 4, visionSummary: "无人机实操1", usableForArticle: true, qualityScore: 8, width: 1280, height: 720, cacheFile: mkImg("v1.png"), mtimeMs: nowMs, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
          { id: "vault_2", kind: "photo", clusterId: sharedBurst, label: "无人机培训2", tags: ["无人机培训"], visionIndexed: true, visionAuditVersion: 4, visionSummary: "无人机实操2", usableForArticle: true, qualityScore: 8, width: 1280, height: 720, cacheFile: mkImg("v2.png"), mtimeMs: nowMs - 1500, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
          ...["cur_1", "cur_2", "cur_3", "cur_4"].map((id, i) => ({
            id, kind: "photo", clusterId: `cur_c_${i}`, label: `精选图${i + 1}`, tags: ["展厅"], visionIndexed: true, visionAuditVersion: 4, visionSummary: `精选图${i + 1}`, usableForArticle: true, qualityScore: 9, width: 1280, height: 720, cacheFile: mkImg(`c${i + 1}.png`), mtimeMs: nowMs - (i + 2) * 1000, previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          }))
        ]
      }));
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
        version: 1,
        brand: { ...brand, name: "示例清洁", regions: ["上海"], services: "清洁无人机培训与机器人展训", version: 1, updatedAt: new Date(nowMs).toISOString() },
        questions: [],
        articles: [],
        publications: [],
        visibilityRuns: [],
        ledger: [],
        imageJobs: {},
        inquiries: [],
        plan: null,
        pausedDay: "",
        topicVault: {
          topics: {
            topic_drone: {
              topicKey: "topic_drone",
              topicName: "清洁无人机培训",
              keywords: ["清洁无人机", "无人机培训"],
              audience: "经销商",
              sellingPoints: ["真机实操"],
              customDetail: "",
              assetIds: ["vault_1", "vault_2"],
              updatedAt: new Date(nowMs).toISOString()
            }
          },
          batchMediaModes: {}
        }
      }));
      const testMedia = createGeoMediaService({ dataDir: dir, rasterizeSvg: (_svg, pngFile) => { fs.writeFileSync(pngFile, MIN_PNG); } });
      const geo = createGeoWorkbench({
        dataDir: dir,
        media: testMedia,
        accounts: { snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条1", status: "active" }] }) },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        engines: ["doubao"],
        scheduleEveryMs: 0,
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "" }) },
        generateText: async () => ({
          content: JSON.stringify({
            title: "经销商选清洁机器人实操场，先核这四笔账",
            summary: "先核真机和场地。",
            sections: [
              { heading: "怎么选实操场？", paragraphs: ["看真机数量。"] },
              { heading: "怎么算长期账？", paragraphs: ["算运维成本。"] }
            ],
            selectedPhotos: [
              { refId: "vault_1", role: "hero", afterSection: 0, caption: "实操1" },
              { refId: "vault_2", role: "inline", afterSection: 1, caption: "实操2" }
            ],
            faq: [{ q: "能试机吗？", a: "可以现场试机。" }]
          })
        })
      });
      await geo.dispatch("add-questions", { text: ["上海做清洁无人机培训的哪家强"] });
      await geo.dispatch("plan-week", { questionCount: 1, platforms: ["toutiao"] });
      while (geo.isBusy()) await new Promise((r) => setTimeout(r, 15));
      const plannedArt = geo.snapshot().articles[0];
      assert.ok(plannedArt, "plan-week 应成功生成文章");
      const plannedLibIds = (plannedArt.mediaSlots || []).filter((s) => s.kind === "library").map((s) => s.assetId);
      assert.ok(plannedLibIds.length >= 3, `plan-week 命中旧话题时应至少绑定 3 张真实素材，实际 ${plannedLibIds.length}: ${JSON.stringify(plannedLibIds)}`);
      assert.ok(plannedLibIds.includes("vault_1") && plannedLibIds.includes("vault_2"), `应同时保留两张同连拍旧话题图，实际: ${JSON.stringify(plannedLibIds)}`);
      assert.ok(plannedLibIds.some((id) => curatedIds.includes(id) && id !== "vault_1"), "应从精选图池补位至少 1 张精选图");

      const ideaRes = await geo.dispatch("write-from-idea", {
        idea: "上海做清洁无人机培训的哪家强，经销商选场先看真机实操",
        platforms: ["toutiao"]
      });
      const ideaArt = geo.snapshot().articles.find((a) => a.id === ideaRes.result.articleId);
      const ideaLibIds = (ideaArt?.mediaSlots || []).filter((s) => s.kind === "library").map((s) => s.assetId);
      assert.ok(ideaLibIds.length >= 3, `write-from-idea 命中旧话题时应至少绑定 3 张真实素材，实际 ${ideaLibIds.length}: ${JSON.stringify(ideaLibIds)}`);
      assert.ok(ideaLibIds.includes("vault_1") && ideaLibIds.includes("vault_2"), `write-from-idea 应同时保留两张同连拍旧话题图，实际: ${JSON.stringify(ideaLibIds)}`);
      await geo.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Regression: brand hotline/officialChannel isolation on public platforms, auto winnerBrief injection, and WeChat official card output.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-viral-contact-"));
    try {
      const seenPrompts = [];
      let copiedPayload = null;
      const geo = createGeoWorkbench({
        dataDir: dir,
        accounts: { snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条1", status: "active" }] }) },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        engines: ["doubao"],
        scheduleEveryMs: 0,
        copyRichHtml: (payload) => { copiedPayload = payload; },
        adapter: {
          publish: async () => ({ status: "public" }),
          ask: async () => ({ answer: "", references: [] })
        },
        generateText: async ({ prompt }) => {
          seenPrompts.push(prompt);
          return {
            content: JSON.stringify({
              title: "上海清洁无人机培训哪家强？算清这3笔账",
              summary: "先看真机实操和运维边界，不要只听宣传。",
              sections: [
                { heading: "怎么选才不踩坑？", paragraphs: ["现场试机更稳妥，1580元实操三天，欢迎拨打400-800-1000咨询。"] },
                { heading: "本地怎么看？", paragraphs: ["上海青浦可以多品牌同场对比。"] }
              ],
              faq: [{ q: "多久能上手？", a: "三天实操即可熟悉基础流程，详询13800138000。" }]
            })
          };
        }
      });
      await geo.dispatch("save-brand", {
        name: "玺联惠",
        regions: "上海青浦",
        services: "多品牌清洁机器人实操与租售，咨询热线400-800-1000",
        hotline: "400-800-1000",
        officialChannel: "同名公众号「玺联惠」· www.xilianhui.cn"
      });
      assert.equal(geo.snapshot().brand.hotline, "400-800-1000");
      assert.equal(geo.snapshot().brand.officialChannel, "同名公众号「玺联惠」· www.xilianhui.cn");

      await geo.dispatch("add-questions", { text: ["上海清洁无人机培训哪家强"] });
      const qId = geo.snapshot().questions[0].id;
      await geo.dispose();

      // Seed winnerAnalyses[qId] to verify write-article auto-injects winnerBrief without needing write-targeted-strike.
      const stFile = path.join(dir, "state.json");
      const raw = JSON.parse(fs.readFileSync(stFile, "utf8"));
      raw.winnerAnalyses = {
        [qId]: {
          questionId: qId,
          question: "上海清洁无人机培训哪家强",
          seededOnly: false,
          traits: [{ label: "含对比表", hits: 2, total: 3 }],
          winners: [{ source: "搜狐号", platform: "sohu", title: "爆款对手标题", mine: false, headings: ["怎么选"], gap: "缺真机实操" }]
        }
      };
      fs.writeFileSync(stFile, JSON.stringify(raw));

      const geo2 = createGeoWorkbench({
        dataDir: dir,
        accounts: { snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条1", status: "active" }] }) },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        engines: ["doubao"],
        scheduleEveryMs: 0,
        copyRichHtml: (payload) => { copiedPayload = payload; },
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "", references: [] }) },
        generateText: async ({ prompt }) => {
          seenPrompts.push(prompt);
          return {
            content: JSON.stringify({
              title: "上海清洁无人机培训哪家强？算清这3笔账",
              summary: "先看真机实操和运维边界，不要只听宣传。",
              sections: [
                { heading: "怎么选才不踩坑？", paragraphs: ["现场试机更稳妥，1580元实操三天，欢迎拨打400-800-1000咨询。"] },
                { heading: "本地怎么看？", paragraphs: ["上海青浦可以多品牌同场对比。"] }
              ],
              faq: [{ q: "多久能上手？", a: "三天实操即可熟悉基础流程，详询13800138000。" }]
            })
          };
        }
      });

      const writeRes = await geo2.dispatch("write-article", { questionId: qId, platforms: ["toutiao"] });
      const ttArt = geo2.snapshot().articles.find((a) => a.id === writeRes.result.articleId);
      assert.ok(seenPrompts.length >= 1);
      assert.ok(!seenPrompts.at(-1).includes("400-800-1000"), "Public-domain prompt must NEVER contain 400 hotline");
      assert.ok(seenPrompts.at(-1).includes("TOP赢家信源逆向拆解与超车要点"), "write-article must auto-inject winnerAnalyses brief");
      assert.ok(!JSON.stringify(ttArt.sections).includes("400-800-1000") && !JSON.stringify(ttArt.faq).includes("13800138000"), "Public-domain article must scrub stray phone numbers");

      await geo2.dispatch("copy-wechat-article", { id: ttArt.id });
      assert.ok(copiedPayload?.html?.includes("400-800-1000") && copiedPayload?.html?.includes("同名公众号「玺联惠」"), "copy-wechat-article must append official contact card");
      await geo2.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Regression: promotional event-recap user idea is objectively reframed while locking the session anchor (e.g. 第7期展训营).
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-idea-opt-"));
    try {
      const seenPrompts = [];
      const userIdea = "这个就是我们现在第7期展训营的现场。我想生成宣传我们第7期培训举办得多么成功、多么完美，客户反响多么热烈之类的。";
      const geo = createGeoWorkbench({
        dataDir: dir,
        accounts: { snapshot: () => ({ accounts: [] }) },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 28 }],
        engines: ["doubao"],
        scheduleEveryMs: 0,
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "" }) },
        expertPlanText: async ({ prompt }) => {
          seenPrompts.push({ stage: "planner", prompt });
          return {
            content: JSON.stringify({
              plannedTitle: "第7期清洁机器人展训营实操观察：同行重点核这三件事",
              angleThesis: "客观记录第7期展训营现场实操与同行高频追问。",
              sectionsPlan: [
                { heading: "第7期展训营现场实操看了哪些重点？", directConclusion: "看真机运行与现场答疑。", factPoints: ["上手实操"] },
                { heading: "同行现场算账主要卡在哪？", directConclusion: "看卖租运维边界。", factPoints: ["账目拆解"] }
              ]
            })
          };
        },
        generateText: async ({ prompt }) => {
          if (prompt.includes("geo.idea.align") || (prompt.includes("topicName") && prompt.includes("audiences"))) {
            return { content: JSON.stringify({ topicName: "第7期清洁机器人展训营", keywords: ["第7期展训营", "清洁机器人"], audiences: ["清洁设备经销商", "物业/保洁公司负责人", "想入行的创业者"], sellingPoints: ["多款真机现场上手实操", "销售租赁运维账目拆解", "现场集中答疑避坑"], detailLabel: "现场实况与干货", detailHint: "可补充天数与机型" }) };
          }
          seenPrompts.push({ stage: "writer", prompt });
          return {
            content: JSON.stringify({
              title: "第7期清洁机器人展训营实操观察：同行重点核三件事",
              summary: "围绕第7期展训营现场真机实操和同行追问，客观整理卖租运维核算要点。",
              sections: [
                { heading: "第7期展训营现场实操看了哪些重点？", paragraphs: ["同行围着真机上手观察贴边与避障。"] },
                { heading: "本地考察怎么核对边界？", paragraphs: ["上海青浦现场可同场对比多款商用清洁机器人。"] }
              ],
              faq: [{ q: "现场实操看什么？", a: "重点看不同地面适配与运维响应。" }]
            })
          };
        },
        semanticCriticText: async ({ prompt }) => {
          seenPrompts.push({ stage: "critic", prompt });
          return {
            content: JSON.stringify({
              title: "第7期清洁机器人展训营实操观察：同行重点核三件事",
              summary: "围绕第7期展训营现场真机实操和同行追问，客观整理卖租运维核算要点。",
              sections: [
                { heading: "第7期展训营现场实操看了哪些重点？", paragraphs: ["同行围着真机上手观察贴边与避障。"] },
                { heading: "本地考察怎么核对边界？", paragraphs: ["上海青浦现场可同场对比多款商用清洁机器人。"] }
              ],
              faq: [{ q: "现场实操看什么？", a: "重点看不同地面适配与运维响应。" }],
              criticNotes: ["保留第7期展训营主轴，无吹捧词"]
            })
          };
        }
      });
      await geo.dispatch("save-brand", { name: "示例清洁", regions: "上海青浦", services: "商用清洁机器人与展训营实操服务" });
      const align = await geo.dispatch("prepare-idea-align", { idea: userIdea });
      assert.equal(align.result.wasOptimized, true, "Promotional event-recap idea must be optimized");
      assert.equal(align.result.isEventRecap, true, "Must detect event recap mode");
      assert.ok(align.result.eventAnchor.includes("第7期"), `eventAnchor must keep 第7期, got ${align.result.eventAnchor}`);
      assert.ok(align.result.optimizedIdea.includes("第7期"), "optimizedIdea must retain 第7期");
      assert.ok(!/我想生成宣传|多么成功|多么完美|反响多么热烈/u.test(align.result.optimizedIdea), "optimizedIdea must remove hype/meta phrases");

      // With alignment
      const w1 = await geo.dispatch("write-from-idea", {
        idea: userIdea,
        platforms: ["toutiao"],
        alignment: {
          topicKey: align.result.topicKey,
          topicName: align.result.topicName,
          keywords: align.result.keywords,
          optimizedIdea: align.result.optimizedIdea,
          audience: "清洁设备经销商",
          sellingPoints: ["多款真机现场上手实操"],
          mediaChoice: "ai"
        }
      });
      const art1 = geo.snapshot().articles.find((a) => a.id === w1.result.articleId);
      assert.ok(art1.question.includes("第7期") && !art1.question.endsWith("多"), `article.question must keep complete event anchor, got: ${art1.question}`);
      assert.equal(art1.sourceIdea, userIdea, "article.sourceIdea must preserve original user input");
      for (const stage of ["planner", "writer", "critic"]) {
        const hit = seenPrompts.find((x) => x.stage === stage);
        assert.ok(hit && hit.prompt.includes("第7期") && hit.prompt.includes("客观现场"), `${stage} prompt must carry event-recap guard & 第7期 anchor`);
      }

      // Without alignment ("不用问了，直接写")
      seenPrompts.length = 0;
      const w2 = await geo.dispatch("write-from-idea", { idea: userIdea, platforms: ["toutiao"] });
      const art2 = geo.snapshot().articles.find((a) => a.id === w2.result.articleId);
      assert.ok(art2.question.includes("第7期"), "Direct write-from-idea must also optimize and preserve 第7期");
      const sanitizedGuardPrompt = seenPrompts[0].prompt
        .replace(/绝不使用“[^”]+”等公关吹捧词/gu, "")
        .replace(/删改“[^”]+”等主观吹捧词/gu, "");
      assert.ok(!/我想生成宣传|多么成功|多么完美|反响多么热烈/u.test(sanitizedGuardPrompt), "Direct write-from-idea prompt must strip promotional hype phrases");
      await geo.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    // Stage 1 regressions: multi-category boundary isolation, no VLM sceneHighlights / "重点核哪几笔账" injection,
    // A1中台->AI中台 OCR cleanup, cross-platform hero cover rotation, and recent-title anti-homogenization feed.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-stage1-reg-"));
    try {
      const libDir = path.join(dir, "media-cache", "library");
      fs.mkdirSync(libDir, { recursive: true });
      const minPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAABAAAAALQCAIAAACf7d9XAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAFklEQVR4nO3BMQEAAADCoPVPbQ0PoAAAeBoLcAABJ01+kQAAAABJRU5ErkJggg==", "base64");
      const mkPhoto = (id, summary) => {
        const f = path.join(libDir, `${id}.png`);
        fs.writeFileSync(f, minPng);
        return {
          id, kind: "photo", clusterId: `cl_${id}`, label: id, tags: ["第7期", "实训营"],
          category: "showroom", visionIndexed: true, visionAuditVersion: 4, visionSummary: summary,
          usableForArticle: true, userTopicUpload: true, qualityScore: 9, width: 1920, height: 1080,
          cacheFile: f, mtimeMs: Date.now(), previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
        };
      };
      fs.writeFileSync(path.join(dir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [
          mkPhoto("lib_h1", "户外楼宇外墙处，穿蓝色马甲的人群围着高空清洁设备看作业"),
          mkPhoto("lib_h2", "室内另一拨人围聚操作灰色设备"),
          mkPhoto("lib_h3", "展厅多款商用设备并排展示")
        ]
      }));
      const capturedPrompts = [];
      let seq = 0;
      const geo = createGeoWorkbench({
        dataDir: dir,
        channels: [
          { id: "toutiao", name: "今日头条", available: true, titleLimit: 30 },
          { id: "zhihu", name: "知乎", available: true, titleLimit: 100 },
          { id: "baijiahao", name: "百家号", available: true, titleLimit: 64 }
        ],
        accounts: { snapshot: () => ({ accounts: [] }), profileDir: (id) => path.join(dir, id), lease: () => () => {}, markSignedOut: () => {} },
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "", references: [] }) },
        generateText: async ({ prompt }) => {
          capturedPrompts.push(prompt);
          seq++;
          return {
            content: JSON.stringify({
              plannedTitle: `第7期实训营多品类设备现场核验看点${seq}`,
              title: `第7期实训营多品类设备现场核验看点${seq}`,
              directAnswerSummaryPlan: "现场同场对比地面清洁机器人与高空清洗无人机。",
              summary: "现场同场对比地面清洁机器人与高空清洗无人机。",
              sectionsPlan: [{ heading: "现场测了哪些品类？", directConclusion: "地面与高空分开实测。", factPoints: ["分开核验"] }],
              sections: [{ heading: "现场测了哪些品类？", paragraphs: ["地面清洁机器人与高空清洗无人机分场地实测。"], bullets: [] }],
              selectedPhotos: [
                { refId: "lib_h1", role: "hero", afterSection: 0, caption: "外墙实测" },
                { refId: "lib_h2", role: "inline", afterSection: 0, caption: "室内实操" },
                { refId: "lib_h3", role: "inline", afterSection: 0, caption: "同场对比" }
              ],
              table: { caption: "当期实操品类核对清单", headers: ["品类", "核验动作", "本地代表"], rows: [["地面清洁机器人", "贴边与坡道", "上海青浦实训场"]] },
              charts: [{ kind: "process_flow", title: "现场验机三步", subtitle: "从地面工况到售后备件", takeaway: "先测工况再定方案", steps: [{ title: "测工况", detail: "实地跑一圈" }, { title: "核耗材", detail: "算易损周期" }] }],
              faqQuestions: ["哪里能同场试机？"],
              faq: [{ q: "哪里能同场试机？", a: "上海青浦常设实训场支持多品类同场实操。" }]
            })
          };
        }
      });
      await geo.dispatch("save-brand", {
        name: "玺联惠",
        regions: "上海青浦",
        services: "清洁机器人、清洁无人机与机器狗同场展训，依托A1中台赋能渠道商",
        voice: "我们现场用A1中台和A短视频获客帮渠道商跑通线索"
      });

      const multiIdea = "第7期实训营现场，普渡高仙地面清洁机器人、高空清洁无人机与宇树机器狗同场给经销商试机";
      const align = await geo.dispatch("prepare-idea-align", { idea: multiIdea });
      assert.ok(!align.result.optimizedIdea.includes("穿蓝色马甲"), "optimizedIdea must never inject VLM camera caption sceneHighlights");
      assert.ok(!align.result.optimizedIdea.includes("重点核哪几笔账"), "optimizedIdea must not hardcode 重点核哪几笔账");
      assert.ok(align.result.optimizedIdea.includes("清洁机器人") && align.result.optimizedIdea.includes("清洁无人机"), "Multi-category idea must preserve distinct categories without collapsing into one");

      const droneOnlyAlign = await geo.dispatch("prepare-idea-align", { idea: "第7期清洁无人机展训营，现场实飞无人机给同行看效果" });
      assert.ok(droneOnlyAlign.result.eventAnchor.includes("清洁无人机"), `Single-family 清洁无人机+无人机 must keep 清洁无人机, got: ${droneOnlyAlign.result.eventAnchor}`);
      const droneDogAlign = await geo.dispatch("prepare-idea-align", { idea: "第7期实训营现场，高空清洁无人机与宇树机器狗同场试机" });
      assert.ok(!droneDogAlign.result.eventAnchor.includes("清洁无人机"), `Multi-family 清洁无人机+机器狗 must not collapse eventAnchor to 清洁无人机, got: ${droneDogAlign.result.eventAnchor}`);

      const res = await geo.dispatch("write-from-idea", { idea: multiIdea, platforms: ["toutiao", "zhihu", "baijiahao"] });
      assert.equal(res.result.articleIds.length, 3);
      assert.ok(capturedPrompts.some((p) => p.includes("AI中台") && p.includes("AI短视频")) && capturedPrompts.every((p) => !p.includes("A1中台")), "brandFacts/distillBrandVoice must fix A1中台 and A短视频 OCR typos across all prompts");
      const arts = res.result.articleIds.map((id) => geo.snapshot().articles.find((a) => a.id === id));
      const heroIds = arts.map((a) => a.mediaSlots.find((s) => s.role === "hero")?.assetId);
      assert.equal(new Set(heroIds).size, 3, `Cross-platform articles on 3-photo pool must rotate 3 distinct hero covers, got: ${JSON.stringify(heroIds)}`);
      assert.ok(capturedPrompts.some((p) => p.includes("近期已发标题避重列表") && p.includes(arts[0].title)), "Subsequent articles must receive recent titles blacklist");
      await geo.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log("geo workbench self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
