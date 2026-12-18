const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { promptRef, withoutPromptTokens } = require("../shared/prompt-ref.cjs");
const {
  MAX_MEDIA_SLOTS,
  intentFrameworkForGroup,
  applyEditorialCriticPass,
  synthesizeFallbackCharts,
  normalizeStructuredArticle,
  renderChartSvg,
  renderTableSvg,
  parseModelJsonObject,
  buildWechatInlineHtml,
  buildPublishPayload,
  createGeoMediaService
} = require("./geo-rich-media.cjs");

// GEO: the company writes down what is true about itself, the AI turns that into articles answering
// the questions customers ask, the user confirms, the software publishes on the user's own media
// accounts, and the AI assistants are asked whether they now mention the company.
// Rules that do not bend: nothing is published without the user's confirmation of that exact text; a
// click whose outcome is not confirmed stays "unknown" and is never redone automatically; a paid AI
// request with an unknown outcome is not repeated until the user asks. Whether an unconfirmed article went
// out is looked up later by the software on the platform's own list, not asked of the user (2026-12-02).
// A week's articles may be confirmed at once (user decision 2026-11-26): each keeps its own day and goes
// out only while the software is open, on that exact confirmed text, at most three a day per account.
const fail = (code, message) => Object.assign(new Error(message), { code });
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const str = (value, max = 100_000) => String(value ?? "").trim().slice(0, max);
const list = (value, max = 200, limit = 30) => [...new Set((Array.isArray(value) ? value : str(value).split(/[\n,，、]/)).map((item) => str(item, max)).filter(Boolean))].slice(0, limit);
const clone = (value) => JSON.parse(JSON.stringify(value));
const dayOf = (iso) => { const date = new Date(iso); return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`; };
const DAY = 86_400_000;
const AI_DAILY_LIMIT = 60, PUBLISH_DAILY_LIMIT = 3, MAX_QUESTIONS = 120, WEEK_SIZE = 10, MAX_ASKS = 40, KEEP_RUNS = 1500;
// Scheduled articles go out only in daytime, on their day or later, and expire after a week unsent.
const PUBLISH_HOURS = [8, 22], SCHEDULE_SLOTS = [[9, 30], [11, 20], [14, 40]], STALE_AFTER = 7 * DAY, PUBLISH_GAP = 20 * 60_000;
const REPORT_STATUSES = ["public", "reviewing", "failed", "unknown"];
// An unconfirmed article is looked up 10 minutes, an hour, 6 hours and a day after its click, then daily, for a week.
// Missing from a list that did show, twice and at least 6 hours on, it did not go out.
const CHECK_AFTER = [10 * 60_000, 60 * 60_000, 6 * 3_600_000, DAY], CHECK_FOR = 7 * DAY, GONE_MISSES = 2, GONE_AFTER = 6 * 3_600_000;
const ENGINES = [{ id: "doubao", name: "豆包" }, { id: "qianwen", name: "千问" }, { id: "deepseek", name: "DeepSeek" }, { id: "yuanbao", name: "元宝" }];
const PLATFORM_ORDER = ["toutiao", "zhihu", "baijiahao", "sohu"];
const INQUIRY_VIA = ["电话", "微信", "抖音私信", "上门", "其他"];
const INQUIRY_FROM = ["豆包", "千问", "DeepSeek", "元宝", "抖音", "搜公司名", "其他", "不记得"];
// Customers' questions, easiest to win first: a place and a product before a bare "which brand is best".
const GROUPS = ["本地", "场景", "价格", "选购", "售后", "大词"];
const PLATFORM_PERSONAS = {
  toutiao: { id: "toutiao", label: "头条·豆包短快体", instruction: "今日头条（豆包信源）：标题 ≤26 字直击痛点或算账冲突，极短段落快节奏现场纪实，正文约 750 到 1050 字。" },
  zhihu: { id: "zhihu", label: "知乎·DeepSeek深度体", instruction: "知乎（DeepSeek/千问信源）：问题拆解式标题，深度逻辑论证与横向参数/模式对比，正文约 1100 到 1450 字。" },
  baijiahao: { id: "baijiahao", label: "百家号·千问直答体", instruction: "百家号（百度/千问长尾信源）：直白搜索词标题，客观评测指南与清晰步骤编号，正文约 850 到 1150 字。" },
  wechat_mp: { id: "wechat_mp", label: "公众号·元宝实证体", instruction: "公众号/搜狐（元宝信源）：一手实训/探厂落地复盘叙事与避坑清单，正文约 950 到 1300 字。" }
};
const PERSONA_ROTATION = ["toutiao", "zhihu", "baijiahao", "wechat_mp"];

function normalizeQuestionCore(text) {
  return String(text || "")
    .replace(/[？?！!。，、；;：:\s]/gu, "")
    .replace(/(?:请问|一般|怎么|如何|哪里|比较|好不好|有哪些|到底|值得吗|合适吗|可以吗|吗|呢)/gu, "");
}

function areQuestionsNearDuplicate(a, b) {
  const ca = normalizeQuestionCore(a);
  const cb = normalizeQuestionCore(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (ca.length >= 6 && cb.length >= 6 && (ca.includes(cb) || cb.includes(ca))) return true;
  const bigrams = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const ga = bigrams(ca), gb = bigrams(cb);
  if (!ga.size || !gb.size) return false;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  const jaccard = inter / (ga.size + gb.size - inter);
  return jaccard >= 0.56;
}
// Where a cited page lives, by the address the AI linked to.
const SOURCES = [[/toutiao\.com|toutiaocdn|snssdk\.com/, "今日头条"], [/douyin\.com|iesdouyin\.com/, "抖音"], [/zhihu\.com/, "知乎"], [/baijiahao\.baidu\.com|mbd\.baidu\.com/, "百家号"],
  [/sohu\.com/, "搜狐"], [/mp\.weixin\.qq\.com|weixin\.qq\.com/, "公众号"], [/csdn\.net/, "CSDN"], [/163\.com/, "网易"], [/baike\.baidu\.com/, "百度百科"], [/baidu\.com/, "百度"], [/qq\.com/, "腾讯"],
  [/bilibili\.com/, "B站"], [/xiaohongshu\.com/, "小红书"], [/sina\.com\.cn|sina\.cn|weibo\.com/, "新浪"], [/36kr\.com/, "36氪"], [/chinanews\.com/, "中新网"], [/ifeng\.com/, "凤凰网"], [/people\.com\.cn/, "人民网"], [/xinhuanet\.com|news\.cn/, "新华网"]];
// The request never went out or was plainly refused: nothing was bought, so it is free to try again.
const AI_NOT_SENT = /^(API_KEY_|SECURE_STORAGE_|AI_INPUT_INVALID$|AI_BALANCE_INSUFFICIENT$|AI_RATE_LIMITED$|AI_REQUEST_REJECTED$|PROVIDER_GATEWAY_UNAVAILABLE$)/;
// The AI answered, but with something unusable: it counts, and asking again is safe.
const AI_ANSWERED_BADLY = /^(AI_RESPONSE_|AI_CONTENT_FILTERED$|GEO_AI_INVALID$)/;

function parseJson(text) {
  const parsed = parseModelJsonObject(text);
  if (parsed && typeof parsed === "object") return parsed;
  throw fail("GEO_AI_INVALID", "AI 返回的内容不完整，这次没有保存。可以再试一次。");
}

function groupOf(text, regions = []) {
  const value = String(text);
  if (/售后|维修|修理|坏了|保养|配件/.test(value)) return "售后";
  if (/多少钱|价格|报价|费用|租金|划算|贵不贵|便宜/.test(value)) return "价格";
  if (regions.some((region) => region && value.includes(region)) || /哪里|附近|本地|同城/.test(value)) return "本地";
  if (/哪个牌子|品牌|排行|排名|哪家好|十大|推荐/.test(value)) return "大词";
  if (/怎么选|如何选|注意|区别|对比|哪个好|还是/.test(value)) return "选购";
  return "场景";
}
function sourceOf(url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return { domain: "", source: "" }; }
  const found = SOURCES.find(([pattern]) => pattern.test(host));
  return { domain: host, source: found ? found[1] : host.replace(/^www\./, "") };
}
// The first item of a numbered recommendation list counts as first place; anywhere else is a mention.
function firstItemNames(answer, names) {
  const lines = String(answer).split(/\n+/);
  const start = lines.findIndex((line) => /^\s*(?:\*\*)?\s*(?:1\s*[.、．)）]|一[、.．]|①)/.test(line));
  if (start < 0) return false;
  const next = lines.findIndex((line, index) => index > start && /^\s*(?:\*\*)?\s*(?:2\s*[.、．)）]|二[、.．]|②)/.test(line));
  const block = lines.slice(start, next < 0 ? start + 3 : next).join("\n").toLowerCase();
  return names.some((name) => block.includes(name.toLowerCase()));
}

// Whether an answer names the company, whether first, and which cited pages are this company's published articles.
function classifyVisibility({ answer = "", references, brand, articles, publications }) {
  const names = [brand.name, ...(brand.aliases || [])].filter(Boolean);
  const hits = names.flatMap((name) => { const at = answer.toLowerCase().indexOf(name.toLowerCase()); return at < 0 ? [] : [{ name, snippet: answer.slice(Math.max(0, at - 50), at + name.length + 80) }]; });
  const normal = (value) => { try { const url = new URL(value); url.hash = ""; return url.href; } catch { return ""; } };
  const mentioned = hits.length > 0;
  return { hits, mentioned, rank: !mentioned ? "none" : firstItemNames(answer, names) ? "top" : "mention", referenceStatus: Array.isArray(references) ? "extracted" : "unknown", references: (references || []).map((ref) => {
    const published = publications.find((item) => item.status === "public" && normal(item.url) && normal(item.url) === normal(ref.url));
    const similar = articles.find((item) => item.title && str(ref.title).toLowerCase() === item.title.toLowerCase());
    const url = /^https?:\/\//.test(ref.url || "") ? str(ref.url, 3000) : "";
    return { title: str(ref.title, 1000), url, ...sourceOf(url), association: published ? "confirmed" : similar ? "suspected" : "unmatched", articleId: published?.articleId || similar?.id || null };
  }) };
}

// The numbers the home page shows, from what was recorded: the last seven days per assistant, thirteen weekly
// rates, the company's own articles any assistant cited, where the assistants look, and this month's inquiries.
function computeStats(state, now) {
  const at = (run) => Date.parse(run.finishedAt || run.startedAt || "") || 0;
  const done = state.visibilityRuns.filter((run) => run.status === "completed");
  const recent = done.filter((run) => at(run) > now - 7 * DAY);
  const engines = ENGINES.map(({ id }) => { const runs = recent.filter((run) => (run.engine || "doubao") === id); return { id, asked: runs.length, mentioned: runs.filter((run) => run.mentioned).length, top: runs.filter((run) => run.rank === "top").length }; });
  const trend = [];
  for (let week = 12; week >= 0; week--) {
    const runs = done.filter((run) => at(run) > now - (week + 1) * 7 * DAY && at(run) <= now - week * 7 * DAY);
    trend.push(runs.length ? Math.round(runs.filter((run) => run.mentioned).length / runs.length * 100) : null);
  }
  const cited = new Set(done.flatMap((run) => (run.references || []).filter((ref) => ref.association === "confirmed" && ref.articleId).map((ref) => ref.articleId)));
  const counts = new Map();
  for (const run of (recent.length ? recent : done.slice(-200))) for (const ref of run.references || []) if (ref.source) counts.set(ref.source, (counts.get(ref.source) || 0) + 1);
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  const sources = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => ({ name, share: Math.round(count / total * 100) }));
  const latest = {};
  for (const run of done) {
    if (!run.questionId) continue;
    const key = `${run.questionId}|${run.engine || "doubao"}`;
    if (!latest[key] || at(latest[key]) <= at(run)) latest[key] = run;
  }
  const questions = Object.fromEntries(state.questions.map((question) => [question.id, ENGINES.map(({ id }) => { const run = latest[`${question.id}|${id}`]; return run ? run.rank || (run.mentioned ? "mention" : "none") : ""; })]));
  const month = new Date(now), monthStart = new Date(month.getFullYear(), month.getMonth(), 1).getTime();
  const inquiries = state.inquiries.filter((item) => Date.parse(item.at) >= monthStart);
  return { asked: recent.length, mentioned: recent.filter((run) => run.mentioned).length, top: recent.filter((run) => run.rank === "top").length, engines, trend, cited: cited.size, sources, questions,
    inquiriesThisMonth: inquiries.length, inquiriesFromAi: inquiries.filter((item) => ["豆包", "千问", "DeepSeek", "元宝"].includes(item.from)).length };
}

function createGeoWorkbench({ dataDir, adapter, accounts, generateText, expertPlanText = null, channels, engines = ["doubao"], media = null, chooseMediaFolder = null, chooseMediaFiles = null, listMainLibraryPaths = null, copyRichHtml = null, onChange = () => {}, onFailure = () => {}, onSuccess = () => {}, clock = () => Date.now(), scheduleEveryMs = 60_000, publishHours = PUBLISH_HOURS }) {
  const succeed = (taskKind) => { try { onSuccess({ taskKind }); } catch {} };
  const file = path.join(dataDir, "state.json");
  const stamp = () => new Date(clock()).toISOString();
  const blank = { version: 1, brand: { version: 0, name: "", aliases: [], regions: [], services: "", cases: "", restrictions: "", voice: "" }, questions: [], articles: [], publications: [], visibilityRuns: [], ledger: [], imageJobs: {}, inquiries: [], plan: null, pausedDay: "" };
  let state;
  try { state = { ...blank, ...JSON.parse(fs.readFileSync(file, "utf8")) }; }
  catch (error) {
    if (error.code !== "ENOENT") throw fail("GEO_STATE_INVALID", "GEO 记录无法读取，原文件已保留，请通过吐槽中心联系处理。");
    state = clone(blank);
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (!state.imageJobs || typeof state.imageJobs !== "object" || Array.isArray(state.imageJobs)) state.imageJobs = {};
  const mediaService = media || createGeoMediaService({ dataDir, clock });
  // Cut off mid-way: a click may have happened; before the click nothing went out.
  for (const item of state.publications) if (item.status === "running") {
    if (item.clickedAt) Object.assign(item, { status: "unknown", reason: "软件中断时已经点了发布，软件会去平台后台查，不会重发。" });
    else Object.assign(item, { status: "failed", reason: "软件中断，没有发出。" });
  }
  let migratedSubmitted = false;
  for (const item of state.publications) {
    if (item.status === "unknown" && /^页面显示已提交。/.test(item.reason || "")) {
      item.status = "reviewing";
      delete item.lookupEnded;
      item.reason = "已提交，平台审核通过后公开。";
      migratedSubmitted = true;
    }
  }
  // A confirmed weekly article that was about to go out waits for its turn again; a one-off confirmation lapses.
  for (const item of state.publications) if (item.status === "queued") {
    if (item.dueAt) item.status = "scheduled";
    else Object.assign(item, { status: "cancelled", reason: "软件重新打开过，这次发布已取消。要发请重新确认。" });
  }
  for (const entry of state.ledger) if (entry.status === "executing") Object.assign(entry, { status: "outcome_unknown", finishedAt: stamp() });
  for (const job of Object.values(state.imageJobs)) if (job && (job.status === "submitting" || job.status === "polling")) {
    Object.assign(job, { status: "outcome_unknown", updatedAt: stamp() });
  }
  for (const run of state.visibilityRuns) if (run.status === "running") Object.assign(run, { status: "failed", reason: "软件中断，可以再查一次。", finishedAt: stamp() });
  if (state.plan?.status === "writing") Object.assign(state.plan, { status: state.plan.items.length ? "ready" : "stopped", message: "软件中断，写好的几篇留着，没写的不会自动接着写。" });
  let busy = "", progress = null, closed = false, stopping = false, current = null, running = Promise.resolve();
  const save = () => writeJsonAtomic(file, state, { mode: 0o600 });
  if (migratedSubmitted) save();
  const channelList = () => channels.map(({ id, name, available, reason, trial, titleLimit }) => ({ id, name, available: available === true, reason: reason || "", trial: trial === true, titleLimit: titleLimit || 0 }));
  const usage = () => {
    const today = dayOf(stamp());
    return { ai: state.ledger.filter((entry) => entry.status !== "not_sent" && entry.kind !== "geo-expert-plan" && dayOf(entry.startedAt) === today).length, aiLimit: AI_DAILY_LIMIT, publishLimit: PUBLISH_DAILY_LIMIT, weekSize: WEEK_SIZE };
  };
  const publishedToday = (accountId) => state.publications.filter((item) => item.accountId === accountId && item.clickedAt && dayOf(item.clickedAt) === dayOf(stamp()) && item.status !== "failed").length;
  const accountList = () => accounts.snapshot().accounts || [];
  const planView = () => {
    if (!state.plan) return null;
    const plan = state.plan;
    const list = accountList();
    return { ...plan, items: plan.items.map((item) => {
      const article = state.articles.find((row) => row.id === item.articleId);
      const publication = state.publications.find((row) => row.planItemId === item.id && row.status !== "cancelled") || state.publications.filter((row) => row.planItemId === item.id).at(-1);
      let resolvedAcc = list.find((row) => row.id === item.accountId);
      if (!resolvedAcc && plan.status === "ready") {
        resolvedAcc = list.find((row) => row.platform === item.platform && row.status === "active") || publishingAccounts()[0];
        if (resolvedAcc) Object.assign(item, { accountId: resolvedAcc.id, platform: resolvedAcc.platform });
      }
      return { ...item, title: article?.title || "（文章已删除）", question: article?.question || "", accountLabel: resolvedAcc?.label || "",
        publicationId: publication?.id || "", status: publication?.status || "", reason: publication?.reason || "", url: publication?.url || "" };
    }) };
  };
  const ensureChartAssetsRegistered = (article) => {
    const norm = normalizeStructuredArticle(article);
    const chartSpecs = norm.charts?.length ? norm.charts : synthesizeFallbackCharts(norm.sections, norm.title);
    for (const c of chartSpecs) mediaService.registerSvgAsset("chart", c.title, renderChartSvg(c));
    if (norm.table) mediaService.registerSvgAsset("table_card", norm.table.caption || "方案对比一览", renderTableSvg(norm.table, `${String(norm.title || "").slice(0, 18)}对比`));
  };

  const protectedAssetIds = () => {
    const ids = new Set();
    for (const art of state.articles) for (const s of art.mediaSlots || []) if (s?.assetId) ids.add(s.assetId);
    for (const pub of state.publications) {
      if (["queued", "scheduled", "running", "failed"].includes(pub.status)) {
        for (const s of pub.approved?.mediaSlots || []) if (s?.assetId) ids.add(s.assetId);
      }
    }
    return ids;
  };
  mediaService.setProtectedIdsProvider?.(protectedAssetIds);
  for (const article of state.articles) {
    ensureChartAssetsRegistered(article);
    for (const s of article.mediaSlots || []) if (s?.assetId) mediaService.recoverAsset?.(s.assetId);
  }

  const purgePrivacyBlockedSlots = (blockedIds = []) => {
    const bad = new Set(blockedIds);
    if (!bad.size) return;
    let changed = false;
    for (const art of state.articles) {
      if (Array.isArray(art.mediaSlots) && art.mediaSlots.some((s) => bad.has(s.assetId))) {
        art.mediaSlots = art.mediaSlots.filter((s) => !bad.has(s.assetId));
        art.revision = (art.revision || 1) + 1;
        art.updatedAt = stamp();
        voidQueued(art);
        changed = true;
      }
    }
    for (const pub of state.publications) {
      if (["queued", "scheduled"].includes(pub.status) && Array.isArray(pub.approved?.mediaSlots) && pub.approved.mediaSlots.some((s) => bad.has(s.assetId))) {
        Object.assign(pub, { status: "cancelled", reason: "检测到涉及隐私的配图已被安全拦截移除，请重新核对确认后再发布。", finishedAt: stamp() });
        changed = true;
      }
    }
    if (changed) commit();
  };

  const articleView = ({ history, ...article }) => {
    const norm = normalizeStructuredArticle(article);
    const job = state.imageJobs[article.id] || null;
    return { ...article, ...norm, imageJob: job ? { status: job.status, hasTaskId: Boolean(job.taskId), assetId: job.assetId || "", updatedAt: job.updatedAt || "" } : null };
  };
  const snapshot = () => clone({ brand: state.brand, questions: state.questions.map((question) => ({ ...question, group: groupOf(question.text, state.brand.regions) })), plannedQuestionIds: pickQuestions(15).map((q) => q.id), articles: state.articles.map(articleView),
    publications: state.publications.map(({ approved, ...item }) => item), visibilityRuns: state.visibilityRuns.slice(-120), inquiries: state.inquiries.slice(-200), plan: planView(),
    stats: computeStats(state, clock()), engines: ENGINES.map((engine) => ({ ...engine, available: engines.includes(engine.id) })), pausedToday: state.pausedDay === dayOf(stamp()),
    usage: usage(), channels: channelList(), aiPending: state.ledger.filter((entry) => entry.status === "outcome_unknown").map(({ id, kind, label, startedAt }) => ({ id, kind, label, startedAt })),
    media: mediaService.publicSnapshot(), busy, progress, accounts: accounts.snapshot() });
  const emit = () => { if (!closed) onChange(snapshot()); };
  const commit = () => { save(); emit(); };
  commit();
  const need = (items, id, message) => { const found = items.find((item) => item.id === id); if (!found) throw fail("GEO_NOT_FOUND", message); return found; };
  const resolveAccount = (id, platform, { allowPlatformFallback = false, article = null } = {}) => {
    const list = accountList();
    const exact = list.find((item) => item.id === id && item.platform === platform);
    if (exact) {
      if (exact.status !== "active") throw fail("GEO_ACCOUNT_REQUIRED", "这个账号还没登录，请先扫码。");
      return exact;
    }
    if (allowPlatformFallback) {
      const fallback = list.find((item) => item.platform === platform && item.status === "active" && (!article || !sentBefore(item, article)))
        || list.find((item) => item.platform === platform && item.status === "active");
      if (fallback) return fallback;
    }
    throw fail("GEO_ACCOUNT_REQUIRED", "这个账号还没登录，请先扫码。");
  };
  const activeAccount = (id, platform) => resolveAccount(id, platform);
  const freezeApproved = (article) => {
    const hasExplicitRich = Boolean(
      article.richStructured
      || (Array.isArray(article.mediaSlots) && article.mediaSlots.length > 0)
      || article.table
      || article.chart
      || (Array.isArray(article.charts) && article.charts.length > 0)
      || (Array.isArray(article.sections) && article.sections.some((s) => s.heading || (s.bullets && s.bullets.length)))
      || (Array.isArray(article.faq) && article.faq.length > 0)
    );
    if (!hasExplicitRich) {
      return { title: article.title, body: article.body, richStructured: false };
    }
    const norm = normalizeStructuredArticle(article);
    return {
      title: norm.title,
      body: norm.body,
      richStructured: true,
      explicitSummary: Boolean(norm.explicitSummary),
      updatedLabel: norm.updatedLabel,
      intentFramework: norm.intentFramework,
      summary: norm.summary,
      sections: norm.sections,
      table: norm.table,
      chart: norm.chart,
      charts: norm.charts,
      faq: norm.faq,
      mediaSlots: norm.mediaSlots,
      coverMode: norm.coverMode
    };
  };
  const contentHash = (article) => {
    const slots = Array.isArray(article.mediaSlots) ? article.mediaSlots : [];
    const charts = Array.isArray(article.charts) ? article.charts : [];
    const coverMode = article.coverMode || "auto";
    if (!slots.length && coverMode === "auto" && !article.chart && !charts.length && !article.table) {
      return hash({ title: article.title, body: article.body });
    }
    return hash({
      title: article.title,
      body: article.body,
      table: article.table || null,
      charts: charts.length ? charts : (article.chart ? [article.chart] : []),
      coverMode,
      mediaSlots: slots.map((s) => ({ role: s.role, afterSection: s.afterSection, kind: s.kind, assetId: s.assetId, caption: s.caption, takeaway: s.takeaway || "" }))
    });
  };
  // Any edit voids confirmations of the old text that have not gone out yet.
  const voidQueued = (article) => { for (const item of state.publications) if (item.articleId === article.id && ["queued", "scheduled"].includes(item.status) && item.contentHash !== contentHash(article)) Object.assign(item, { status: "cancelled", reason: "文章改过了，这次发布已取消，请重新确认。" }); };
  const sentBefore = (account, article) => state.publications.some((item) => item.accountId === account.id && item.contentHash === contentHash(article) && !["failed", "cancelled"].includes(item.status));

  async function generate(kind, label, prompt, parse, callFn = generateText, extraOpts = {}) {
    const requestHash = hash({ kind, prompt });
    if (state.ledger.some((entry) => entry.requestHash === requestHash && entry.status === "outcome_unknown")) throw fail("GEO_AI_PENDING", "上次同样的请求没有等到结果。确认要重新生成，请点「再试一次」。");
    const previous = state.ledger.find((entry) => entry.requestHash === requestHash && entry.status === "completed" && entry.content);
    if (previous) return parse(previous.content);
    if (kind !== "geo-expert-plan" && usage().ai >= AI_DAILY_LIMIT) throw fail("GEO_AI_LIMIT", `今天已经用了 ${AI_DAILY_LIMIT} 次 AI 写作，明天再来。`);
    if (!callFn) throw fail("GEO_AI_UNAVAILABLE", "AI 服务还没有连接，请重新打开软件。");
    const entry = { id: randomUUID(), kind, label: str(label, 200), requestHash, status: "executing", startedAt: stamp(), usage: null };
    state.ledger.push(entry); commit();
    try {
      const result = await callFn({ kind, prompt, ...extraOpts });
      const content = str(result?.content);
      Object.assign(entry, { finishedAt: stamp(), usage: result?.usage || null });
      if (!content) throw fail("GEO_AI_INVALID", "AI 没有返回内容，可以再试一次。");
      const parsed = parse(content);
      Object.assign(entry, { status: "completed", content });
      save();
      return parsed;
    } catch (error) {
      const code = String(error.code || "");
      entry.status = AI_NOT_SENT.test(code) ? "not_sent" : AI_ANSWERED_BADLY.test(code) ? "unusable" : "outcome_unknown";
      entry.finishedAt = entry.finishedAt || stamp();
      save();
      throw error;
    }
  }
  const brandFacts = () => ({ 公司: state.brand.name, 别名: state.brand.aliases, 服务地区: state.brand.regions, 产品和服务: state.brand.services, 真实案例: state.brand.cases, 不能说的内容: state.brand.restrictions, ...(state.brand.voice ? { 老板原话与公众号素材: state.brand.voice } : {}) });
  const requireBrand = () => { if (!state.brand.name || !state.brand.services) throw fail("GEO_BRAND_REQUIRED", "请先填好公司名称和卖什么。"); };

  function saveBrand(p) {
    if (!str(p.name, 200)) throw fail("GEO_BRAND_REQUIRED", "请填写公司名称。");
    if (!str(p.services)) throw fail("GEO_BRAND_REQUIRED", "请写一下你卖什么。");
    state.brand = { version: state.brand.version + 1, name: str(p.name, 200), aliases: list(p.aliases), regions: list(p.regions), services: str(p.services, 8000), cases: str(p.cases, 8000), restrictions: str(p.restrictions, 4000), voice: str(p.voice ?? state.brand.voice, 4000), updatedAt: stamp() };
  }
  // Only line breaks separate questions: a comma is part of what the customer asks.
  function addQuestions(texts, { semanticDedup = false, freshBatch = false } = {}) {
    const incoming = list(Array.isArray(texts) ? texts : str(texts).split(/\n+/), 200, MAX_QUESTIONS);
    if (freshBatch && state.questions.length + incoming.length > MAX_QUESTIONS) {
      const needFree = state.questions.length + incoming.length - MAX_QUESTIONS;
      const usedQIds = new Set([
        ...state.articles.map((a) => a.questionId).filter(Boolean),
        ...state.visibilityRuns.map((r) => r.questionId).filter(Boolean)
      ]);
      let removed = 0;
      state.questions = state.questions.filter((q) => {
        if (removed < needFree && !usedQIds.has(q.id)) { removed += 1; return false; }
        return true;
      });
    }
    for (const text of incoming) {
      if (state.questions.length >= MAX_QUESTIONS) throw fail("GEO_QUESTION_LIMIT", `问题最多 ${MAX_QUESTIONS} 个，先删掉一些。`);
      const dup = state.questions.some((item) => item.text === text || (semanticDedup && areQuestionsNearDuplicate(item.text, text)));
      if (!dup) state.questions.push({ id: randomUUID(), text, createdAt: stamp(), ...(freshBatch ? { freshAt: clock() } : {}) });
    }
  }
  const isUnknownPromptErr = (err) => String(err?.code || "") === "AI_REQUEST_REJECTED" && (err?.httpStatus === 422 || /prompt/i.test(String(err?.message || "")));
  const recentUsedAssetCounts = (excludeArticleId = "") => {
    const counts = new Map();
    for (const art of state.articles) {
      if (art.id === excludeArticleId) continue;
      for (const s of art.mediaSlots || []) {
        if (s?.kind === "library" && s.assetId) {
          counts.set(s.assetId, (counts.get(s.assetId) || 0) + 1);
          const sKey = media.shotKeyOf?.(s.assetId);
          if (sKey && sKey !== s.assetId) counts.set(sKey, (counts.get(sKey) || 0) + 1);
        }
      }
    }
    return counts;
  };
  const citationGapForQuestion = (questionId) => {
    if (!questionId) return [];
    const titles = [];
    for (let i = state.visibilityRuns.length - 1; i >= 0 && titles.length < 5; i--) {
      const run = state.visibilityRuns[i];
      if (run.questionId !== questionId || run.status !== "completed" || run.rank === "top") continue;
      for (const ref of run.references || []) {
        const t = withoutPromptTokens(str(ref?.title, 60));
        if (ref?.association === "unmatched" && t && !titles.includes(t)) {
          titles.push(t);
          if (titles.length >= 5) break;
        }
      }
    }
    return titles;
  };

  let preferredQuestionPromptVer = 4;
  let preferredArticlePromptVer = 9;
let preferredPlannerPromptVer = 5;
let preferredWriterPromptVer = 5;
const CLIENT_EDITORIAL_GUARD = "【硬性要求】①覆盖商用洗地、工业干扫、洗扫一体、园区割草及多品牌供应链租售运维全行业，不窄化成仅做外墙/玻璃幕墙；②严格按当前年月写作，严禁把5月等超过2个月前的旧归档月份写进文章（玻璃幕墙实操按11月或最近表述）；③零“看实力、看售后”等正确废话，讲透工况机理与生意账本；④严禁把“结合…画面，强调…”、“用结构图把…串起来”、“如图所示”或图片图注原文写进正文段落。";

  async function suggestQuestions({ countNeeded = 10, refreshBatch = false } = {}) {
    requireBrand();
    if (typeof mediaService.syncContentEngineLibrary === "function") {
      await mediaService.syncContentEngineLibrary({ protectedIds: protectedAssetIds(), autoVision: false }).catch(() => {});
    }
    const parseQuestions = (content) => {
      const result = parseJson(content);
      if (!Array.isArray(result.questions) || !result.questions.some((item) => typeof item === "string" && item.trim())) throw fail("GEO_AI_INVALID", "AI 没有给出可用的问题，可以再试一次。");
      return result;
    };
    const evo = mediaService.getEvolutionDigest?.() || null;
    const wantedCount = Math.max(6, Math.min(15, Number(countNeeded) || 10));
    const currentQueue = refreshBatch ? pickQuestions(wantedCount).map((q) => q.text) : [];
    const payloadV3 = {
      ...brandFacts(),
      ...(evo ? { 公司演进与最新素材洞察: evo } : {}),
      ...(currentQueue.length ? { 当前待换掉的旧问题_请务必避开这些角度换一批全新的客户常问真问题: currentQueue } : {}),
      已有问题列表: state.questions.map((q) => q.text).slice(-30),
      需要生成数量: wantedCount
    };
    const payloadV2 = evo ? { ...brandFacts(), 公司演进与最新素材洞察: evo } : brandFacts();
    let text;
    for (const ver of [preferredQuestionPromptVer, 3, 2, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
      try {
        const body = ver >= 3 ? payloadV3 : ver === 2 ? payloadV2 : brandFacts();
        text = await generate("geo-questions", "按最新素材与公司资料推荐问题", `${promptRef("geo.questions.p1", ver)}${JSON.stringify(body)}`, parseQuestions);
        preferredQuestionPromptVer = ver;
        break;
      } catch (err) {
        if (!isUnknownPromptErr(err) || ver === 1) throw err;
      }
    }
    addQuestions(text.questions.filter((item) => typeof item === "string"), { semanticDedup: true, freshBatch: Boolean(refreshBatch) });
  }

  async function writeFor(question, {
    lockedPhotos = null,
    platformPersona = null,
    siblingQuestions = [],
    excludedAssetIds = null,
    onStage = null,
    idea = ""
  } = {}) {
    const cleanIdea = str(idea, 2000);
    const ideaDirective = cleanIdea ? `${promptRef("geo.idea.directive", 1)}${cleanIdea}\n` : "";
    const written = state.articles.filter((item) => item.questionId === question.id).length;
    const now = new Date(clock());
    const intentGroup = groupOf(question.text, state.brand.regions);
    const framework = intentFrameworkForGroup(intentGroup);
    const usedCounts = recentUsedAssetCounts();
    const retrievedPhotos = Array.isArray(lockedPhotos) && lockedPhotos.length
      ? lockedPhotos
      : mediaService.retrievePhotosForQuestion({
        questionText: question.text,
        intentGroup,
        limit: expertPlanText ? 5 : 4,
        usedAssetCounts: usedCounts,
        excludedAssetIds
      });
    const evo = mediaService.getEvolutionDigest?.() || null;
    const citationGaps = citationGapForQuestion(question.id);
    const persona = platformPersona || PLATFORM_PERSONAS.toutiao;
    const guardedPersonaInstruction = `${persona.instruction} ${CLIENT_EDITORIAL_GUARD}`;
    const parseArticleOutput = (content) => {
      const parsed = parseJson(content);
      const norm = normalizeStructuredArticle({ ...parsed, intentFramework: parsed?.intentFramework || framework });
      if (!norm.title || !norm.body) throw fail("GEO_AI_INVALID", "AI 没有写完整，这次没有保存。可以再试一次。");
      return norm;
    };

    let norm = null;
    let blueprint = null;
    if (typeof expertPlanText === "function") {
      try {
        onStage?.("planner", `选题总编正在定纲立论：《${str(question.text, 20)}》`);
        const plannerInput = {
          ...brandFacts(),
          客户问题: question.text,
          ...(written ? { 历史版本提示: `这是第 ${written + 1} 版，请换一个角度与切入点` } : {}),
          文章意图骨架: framework,
          目标平台文体要求: guardedPersonaInstruction,
          ...(siblingQuestions.length ? { 同批其余文章题目与切入点: siblingQuestions } : {}),
          ...(evo ? { 公司演进与最新动态: evo } : {}),
          ...(retrievedPhotos.length ? { 本篇候选高清实拍与视频帧: retrievedPhotos } : {}),
          ...(citationGaps.length ? { 竞品信源缺口参考: citationGaps } : {})
        };
        for (const pVer of [preferredPlannerPromptVer, 4, 3, 2, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
          try {
            const plannerPrompt = `${ideaDirective}${promptRef("geo.expert.planner_visual.user", pVer)}${JSON.stringify(plannerInput)}\n当前年月：${now.getFullYear()} 年 ${now.getMonth() + 1} 月`;
            blueprint = await generate("geo-expert-plan", `策略规划：${question.text}`, plannerPrompt, (content) => {
              const parsed = parseJson(content);
              if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sectionsPlan) || !parsed.sectionsPlan.length) {
                throw fail("GEO_AI_INVALID", "策略总编规划返回不完整。");
              }
              return parsed;
            }, expertPlanText);
            preferredPlannerPromptVer = pVer;
            break;
          } catch (err) {
            if (!isUnknownPromptErr(err) || pVer === 1) throw err;
          }
        }
        for (const sec of blueprint.sectionsPlan || []) {
          if (sec && typeof sec === "object") delete sec.proseVisualBridge;
        }

        onStage?.("writer", `金牌主笔正在精写《${str(blueprint.plannedTitle || question.text, 22)}》`);
        const writerInput = {
          ...brandFacts(),
          客户问题: question.text,
          目标平台文体要求: guardedPersonaInstruction,
          专家团锁定规划蓝图: blueprint,
          ...(retrievedPhotos.length ? { 本篇候选高清实拍与视频帧: retrievedPhotos } : {})
        };
        for (const wVer of [preferredWriterPromptVer, 4, 3, 2, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
          try {
            const writerPrompt = `${ideaDirective}${promptRef("geo.expert.writer_critic.user", wVer)}${JSON.stringify(writerInput)}\n当前年月：${now.getFullYear()} 年 ${now.getMonth() + 1} 月`;
            norm = await generate("geo-article", question.text, writerPrompt, parseArticleOutput, generateText, { expertMode: true });
            preferredWriterPromptVer = wVer;
            break;
          } catch (err) {
            if (!isUnknownPromptErr(err) || wVer === 1) throw err;
          }
        }
      } catch (err) {
        if (!isUnknownPromptErr(err)) {
          if (blueprint) throw err;
        }
        blueprint = null;
      }
    }

    if (!norm) {
      onStage?.("writer", `金牌主笔正在撰写《${str(question.text, 22)}》`);
      const contextPayload5 = {
        ...brandFacts(),
        文章意图骨架: framework,
        目标平台文体要求: guardedPersonaInstruction,
        ...(siblingQuestions.length ? { 同批其余文章题目与切入点: siblingQuestions } : {}),
        ...(evo ? { 公司演进与最新动态: evo } : {}),
        ...(retrievedPhotos.length ? { 本篇专属锁定实拍画面: retrievedPhotos } : {}),
        ...(citationGaps.length ? { 竞品信源缺口参考: citationGaps } : {})
      };
      const contextPayload4 = {
        ...brandFacts(),
        文章意图骨架: framework,
        ...(evo ? { 公司演进与最新动态: evo } : {}),
        ...(retrievedPhotos.length ? { 已检索最新实拍素材: retrievedPhotos } : {}),
        ...(citationGaps.length ? { 竞品信源缺口参考: citationGaps } : {})
      };
      const buildPrompt = (ver) => `${ideaDirective}${promptRef("geo.article_request.p1")}${question.text}」。${written ? `这是第 ${written + 1} 版，请换一个角度和结构来写，不要和前面的版本雷同。` : ""}${promptRef("geo.article_request.p2", ver)}${JSON.stringify(ver >= 5 ? contextPayload5 : ver >= 4 ? contextPayload4 : brandFacts())}\n当前年月：${now.getFullYear()} 年 ${now.getMonth() + 1} 月`;
      for (const ver of [preferredArticlePromptVer, 8, 7, 6, 5, 4, 3, 2].filter((v, i, a) => v >= 2 && a.indexOf(v) === i)) {
        try {
          norm = await generate("geo-article", question.text, buildPrompt(ver), parseArticleOutput);
          preferredArticlePromptVer = ver;
          break;
        } catch (err) {
          if (!isUnknownPromptErr(err) || ver === 2) throw err;
        }
      }
    }

    onStage?.("critic", `审校主编正在标红重点、加Emoji并排版…`);
    const critiqued = applyEditorialCriticPass(norm, blueprint);
    const canAutoAi = Boolean(mediaService.publicSnapshot?.().aiAvailable && typeof mediaService.generateSceneSupplement === "function");
    const aiSupplements = critiqued.aiSceneSupplements || [];
    const autoSlots = mediaService.autoBindArticleMedia(critiqued, {
      usedAssetCounts: usedCounts,
      intentGroup,
      lockedPhotos: retrievedPhotos,
      excludedAssetIds,
      strictSelectedOnly: Boolean(blueprint),
      allowEmptyLibrarySlots: canAutoAi && aiSupplements.length > 0
    });

    if (canAutoAi && aiSupplements.length > 0) {
      const currentLibCount = autoSlots.filter((s) => s.kind === "library").length;
      const maxAi = Math.min(2, aiSupplements.length, Math.max(0, 4 - currentLibCount));
      for (let aiIdx = 0; aiIdx < maxAi; aiIdx++) {
        if (closed || stopping) break;
        const sup = aiSupplements[aiIdx];
        onStage?.("visual", `配图导演正在用 AI 绘制配图：${str(sup.caption || sup.sceneHint, 16)}`);
        try {
          const aiAsset = await mediaService.generateSceneSupplement({ sceneHint: sup.sceneHint });
          if (aiAsset?.id) {
            const hasHero = autoSlots.some((s) => s.role === "hero");
            autoSlots.push({
              slotId: `slot_ai_${aiIdx + 1}`,
              role: hasHero ? "inline" : "hero",
              afterSection: Math.min(Math.max(0, (critiqued.sections?.length || 1) - 1), sup.afterSection || 1),
              kind: "ai",
              assetId: aiAsset.id,
              caption: sup.caption || "AI 定制场景配图"
            });
          }
        } catch {
          // Graceful skip if AI image fails or times out without blocking the article.
        }
      }
    }

    const finalNorm = normalizeStructuredArticle({ ...critiqued, mediaSlots: autoSlots.slice(0, MAX_MEDIA_SLOTS) });
    const article = {
      id: randomUUID(),
      revision: 1,
      ...finalNorm,
      expertReview: critiqued.expertReview || null,
      targetPersona: persona.id,
      targetPersonaLabel: persona.label,
      questionId: question.id,
      question: question.text,
      ...(cleanIdea ? { sourceIdea: cleanIdea } : {}),
      brandVersion: state.brand.version,
      createdAt: stamp(),
      updatedAt: stamp(),
      history: []
    };
    state.articles.unshift(article);
    return article;
  }
  async function writeArticle(p) {
    requireBrand();
    const q = need(state.questions, p.questionId, "没有找到这个问题。");
    const startedAt = clock();
    progress = { done: 0, total: 1, activeExpert: "planner", stage: "writing_articles", stageLabel: "四位专家正在接力创作文章…", currentItem: q.text, startedAt };
    emit();
    try {
      await writeFor(q, {
        onStage: (expertKey, detailText) => {
          if (progress) {
            progress.activeExpert = expertKey;
            progress.currentItem = detailText;
            emit();
          }
        }
      });
    } finally {
      progress = null;
    }
  }
  async function writeFromIdea(p = {}) {
    requireBrand();
    const rawIdea = String(p?.idea ?? "").trim();
    if (rawIdea.length < 10) throw fail("GEO_IDEA_TOO_SHORT", "请至少写 10 个字的核心想法，方便专家围绕你的观点展开。");
    if (rawIdea.length > 2000) throw fail("GEO_IDEA_TOO_LONG", "核心想法最多 2000 字，请精简后再生成。");
    const q = { id: `idea_${randomUUID().slice(0, 8)}`, text: str(rawIdea.replace(/\s+/g, " "), 40), group: "观点" };
    const startedAt = clock();
    progress = { done: 0, total: 1, activeExpert: "planner", stage: "writing_articles", stageLabel: "四位专家正在围绕你的想法创作…", currentItem: q.text, startedAt };
    emit();
    try {
      await writeFor(q, {
        idea: rawIdea,
        onStage: (expertKey, detailText) => {
          if (progress) {
            progress.activeExpert = expertKey;
            progress.currentItem = detailText;
            emit();
          }
        }
      });
    } finally {
      progress = null;
    }
  }
  function addArticle(p) {
    if (!str(p.title, 100) || !str(p.body)) throw fail("GEO_ARTICLE_INVALID", "标题和正文都不能空。");
    const norm = normalizeStructuredArticle({ title: str(p.title, 100), body: str(p.body) });
    const autoSlots = mediaService.autoBindArticleMedia(norm);
    state.articles.unshift({ id: randomUUID(), revision: 1, ...normalizeStructuredArticle({ ...norm, mediaSlots: autoSlots }), questionId: "", question: "", brandVersion: state.brand.version, createdAt: stamp(), updatedAt: stamp(), history: [] });
  }
  function saveArticle(p) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    const nextTitle = str(p.title ?? article.title, 100);
    const hasExplicitBody = typeof p.body === "string";
    const nextBodyRaw = hasExplicitBody ? str(p.body) : article.body;
    if (!nextTitle || !nextBodyRaw) throw fail("GEO_ARTICLE_INVALID", "标题和正文都不能空。");
    const nextInput = {
      ...article,
      title: nextTitle,
      body: nextBodyRaw,
      ...(hasExplicitBody && !Array.isArray(p.sections) ? { updatedLabel: "", explicitSummary: false, richStructured: false, sections: [], summary: "", faq: [], table: p.table !== undefined ? p.table : null } : {}),
      ...(Array.isArray(p.sections) ? { sections: p.sections } : {}),
      ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
      ...(p.table !== undefined ? { table: p.table } : {}),
      ...(p.chart !== undefined ? { chart: p.chart } : {}),
      ...(Array.isArray(p.charts) ? { charts: p.charts } : {}),
      ...(Array.isArray(p.faq) ? { faq: p.faq } : {}),
      ...(Array.isArray(p.mediaSlots) ? { mediaSlots: p.mediaSlots } : {}),
      ...(typeof p.coverMode === "string" ? { coverMode: p.coverMode } : {})
    };
    const nextNorm = normalizeStructuredArticle(nextInput);
    ensureChartAssetsRegistered(nextNorm);
    const beforeHash = contentHash(article);
    const afterHash = contentHash(nextNorm);
    if (beforeHash === afterHash && article.title === nextNorm.title && article.body === nextNorm.body) return;
    article.history = [...(article.history || []), { revision: article.revision, title: article.title, body: article.body }].slice(-20);
    Object.assign(article, nextNorm, { revision: article.revision + 1, updatedAt: stamp() });
    voidQueued(article);
  }
  function rebindArticleMedia(p) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    const slots = mediaService.autoBindArticleMedia(article, { usedAssetCounts: recentUsedAssetCounts(article.id) });
    saveArticle({ id: article.id, title: article.title, body: article.body, sections: article.sections, summary: article.summary, table: article.table, chart: article.chart, charts: article.charts, faq: article.faq, mediaSlots: slots, coverMode: article.coverMode });
  }
  function copyWechatArticle(p) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    if (typeof copyRichHtml !== "function") throw fail("GEO_CLIPBOARD_UNAVAILABLE", "当前环境暂不支持富文本剪贴板复制。");
    const payload = buildWechatInlineHtml({
      article,
      resolveAssetDataUrl: mediaService.resolveAssetDataUrl,
      resolveAssetMeta: mediaService.resolveAssetPreview
    });
    copyRichHtml(payload);
  }
  function removeArticle(p) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    if (state.publications.some((item) => item.articleId === article.id && ["running", "queued"].includes(item.status))) throw fail("GEO_ARTICLE_BUSY", "这篇文章正在发布，等发完再删。");
    for (const item of state.publications) if (item.articleId === article.id && item.status === "scheduled") Object.assign(item, { status: "cancelled", reason: "文章删了，这次不发了。", finishedAt: stamp() });
    if (state.plan && state.plan.status !== "confirmed") state.plan.items = state.plan.items.filter((item) => item.articleId !== article.id);
    state.articles = state.articles.filter((item) => item !== article);
  }
  function removeArticles(p = {}) {
    const mode = str(p.mode, 32);
    const idSet = Array.isArray(p.ids) && p.ids.length ? new Set(p.ids.map((v) => str(v, 80)).filter(Boolean)) : null;
    const busyIds = new Set(state.publications.filter((item) => ["running", "queued"].includes(item.status)).map((item) => item.articleId));
    const protectedStatuses = new Set(["public", "scheduled", "queued", "running", "reviewing", "unknown"]);
    const keepForUnpublished = new Set(state.publications.filter((item) => protectedStatuses.has(item.status)).map((item) => item.articleId));

    const toRemove = new Set();
    let skippedBusy = 0;
    for (const article of state.articles) {
      const matched = idSet ? idSet.has(article.id) : mode === "all" ? true : mode === "unpublished" ? !keepForUnpublished.has(article.id) : false;
      if (!matched) continue;
      if (busyIds.has(article.id)) { skippedBusy += 1; continue; }
      toRemove.add(article.id);
    }
    if (toRemove.size) {
      for (const item of state.publications) {
        if (toRemove.has(item.articleId) && item.status === "scheduled") {
          Object.assign(item, { status: "cancelled", reason: "文章已批量清理，这次不发了。", finishedAt: stamp() });
        }
      }
      if (state.plan && state.plan.status !== "confirmed") {
        state.plan.items = state.plan.items.filter((item) => !toRemove.has(item.articleId));
        if (state.plan.items.length === 0) state.plan = null;
      }
      state.articles = state.articles.filter((item) => !toRemove.has(item.id));
    }
    return { removed: toRemove.size, skippedBusy };
  }

  // The user's one confirmation: this exact text, to these accounts. Publishing starts right away.
  function confirmPublish(p) {
    const article = need(state.articles, p.articleId, "没有找到这篇文章。");
    const targets = Array.isArray(p.targets) ? p.targets : [];
    if (!targets.length) throw fail("GEO_TARGET_REQUIRED", "请选择要发到哪个账号。");
    const checked = targets.map(({ platform, accountId }) => {
      const channel = channels.find((item) => item.id === platform);
      if (!channel?.available) throw fail("GEO_CHANNEL_UNAVAILABLE", `${channel?.name || "这个平台"}还没开放发布。`);
      if (channel.titleLimit && article.title.length > channel.titleLimit) throw fail("GEO_TITLE_TOO_LONG", `${channel.name}的标题最多 ${channel.titleLimit} 个字，这篇有 ${article.title.length} 个字。请先改短。`);
      return { platform, account: activeAccount(accountId, platform) };
    });
    let added = 0;
    for (const { platform, account } of checked) {
      // The same text never goes to the same account twice, unless the earlier try is known to have failed.
      if (sentBefore(account, article)) continue;
      state.publications.push({ id: randomUUID(), articleId: article.id, revision: article.revision, title: article.title, platform, accountId: account.id, accountLabel: account.label, contentHash: contentHash(article), approved: freezeApproved(article), status: "queued", reason: "", url: "", confirmedAt: stamp(), clickedAt: "", finishedAt: "" });
      added += 1;
    }
    setImmediate(() => void pump());
    return { added };
  }

  // Never repeat the same or near-duplicate question within a batch; balance intent groups and prioritize fresh media topics.
  function pickQuestions(count) {
    const now = clock(), stats = computeStats(state, now);
    const recentHit = (question) => (stats.questions[question.id] || []).some((rank) => rank === "top" || rank === "mention");
    const versions = (question) => state.articles.filter((item) => item.questionId === question.id).length;
    const recentFocus = (mediaService.publicSnapshot?.().recentFocus || []).filter(Boolean);
    const matchesFocus = (question) => recentFocus.some((topic) => topic.length >= 2 && question.text.includes(topic.replace(/^\d+[.、]/u, ""))) ? 0 : 1;
    const ranked = [...state.questions].sort((a, b) => (versions(a) > 0) - (versions(b) > 0)
      || (Number(b.freshAt) || 0) - (Number(a.freshAt) || 0)
      || recentHit(a) - recentHit(b)
      || matchesFocus(a) - matchesFocus(b)
      || GROUPS.indexOf(groupOf(a.text, state.brand.regions)) - GROUPS.indexOf(groupOf(b.text, state.brand.regions))
      || versions(a) - versions(b));

    const isNicheAerial = (text) => /无人机|幕墙|高空|外墙/u.test(String(text || ""));
    const maxAerial = count >= 5 ? 1 : 0;
    const chosen = [];
    let aerialUsed = 0;
    for (const q of ranked) {
      if (chosen.length >= count) break;
      if (chosen.some((item) => item.id === q.id || areQuestionsNearDuplicate(item.text, q.text))) continue;
      if (isNicheAerial(q.text) && aerialUsed >= maxAerial) continue;
      chosen.push(q);
      if (isNicheAerial(q.text)) aerialUsed += 1;
    }
    if (chosen.length < count) {
      for (const q of ranked) {
        if (chosen.length >= count) break;
        if (chosen.some((item) => item.id === q.id || areQuestionsNearDuplicate(item.text, q.text))) continue;
        chosen.push(q);
      }
    }
    return chosen;
  }
  function publishingAccounts() {
    const cited = computeStats(state, clock()).sources.map((item) => item.name);
    const nameOf = (platform) => channels.find((item) => item.id === platform)?.name || "";
    const order = (platform) => { const at = cited.findIndex((name) => nameOf(platform).includes(name) || name.includes(nameOf(platform).replace(/号$/, ""))); return at < 0 ? 50 + PLATFORM_ORDER.indexOf(platform) : at; };
    return accountList().filter((account) => account.status === "active" && channels.some((item) => item.id === account.platform && item.available)).sort((a, b) => order(a.platform) - order(b.platform));
  }
  function slotsFrom(now, count) {
    const first = new Date(now), start = first.getHours() >= 20 ? 1 : 0, slots = [];
    for (let index = 0; index < count; index++) {
      const day = start + Math.floor(index * 7 / count), sameDay = slots.filter((slot) => slot.day === day).length;
      const [hour, minute] = SCHEDULE_SLOTS[Math.min(sameDay, SCHEDULE_SLOTS.length - 1)];
      const at = new Date(first.getFullYear(), first.getMonth(), first.getDate() + day, hour, minute);
      slots.push({ day, due: (at.getTime() < now ? new Date(now + 10 * 60_000) : at).toISOString() });
    }
    return slots;
  }
  function assignPlan() {
    const plan = state.plan, pool = publishingAccounts();
    const slots = slotsFrom(Date.parse(plan.createdAt) || clock(), plan.items.length);
    plan.items.forEach((item, index) => {
      const article = state.articles.find((row) => row.id === item.articleId);
      const fits = pool.filter((account) => { const limit = channels.find((channel) => channel.id === account.platform)?.titleLimit; return !limit || !article || article.title.length <= limit; });
      const account = (fits.length ? fits : pool)[index % (fits.length || pool.length || 1)];
      Object.assign(item, { accountId: account?.id || "", platform: account?.platform || "", due: slots[index].due });
    });
  }
  function planWeek(p = {}) {
    if (busy) throw fail("GEO_BUSY", "上一件事还没做完，请稍等。");
    requireBrand();
    const targetCount = Math.max(1, Math.min(15, Number(p?.count) || WEEK_SIZE));
    const autoExpand = p?.autoExpandQuestions === true || (p?.autoSuggestIfEmpty === true && !state.questions.length);
    if (!state.questions.length && !autoExpand) throw fail("GEO_QUESTION_REQUIRED", "还没有问题，先加几个客户会问的问题。");
    if (!publishingAccounts().length) throw fail("GEO_ACCOUNT_REQUIRED", "还没有登录发文章的平台，先扫码登录一个。");
    if (state.plan && ["writing", "ready"].includes(state.plan.status) && state.plan.items.length) throw fail("GEO_PLAN_OPEN", "上一批内容还没确认，先确认或者放弃它。");
    if (usage().ai >= AI_DAILY_LIMIT) throw fail("GEO_AI_LIMIT", `今天已经用了 ${AI_DAILY_LIMIT} 次 AI 写作，明天再来。`);
    const initialPicked = state.questions.length ? pickQuestions(targetCount) : [];
    const startedAt = clock();
    state.plan = { id: randomUUID(), createdAt: stamp(), status: "writing", total: autoExpand ? targetCount : initialPicked.length, items: [], message: "" };
    busy = "planning";
    progress = {
      done: 0,
      total: state.plan.total,
      activeExpert: "visual",
      stage: "syncing_media",
      stageLabel: "1/4 配图导演正在整理照片/视频，准备精挑素材…",
      currentItem: "",
      startedAt
    };
    stopping = false;
    commit();
    running = (async () => {
      try {
        if (mediaService?.syncContentEngineLibrary) {
          try { await mediaService.syncContentEngineLibrary(); } catch {}
        }
        const mediaSnap = mediaService?.publicSnapshot?.();
        if (mediaSnap?.aiAvailable && (mediaSnap.assets || []).some((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.visionIndexed)) {
          try { await mediaService.indexUnanalyzedAssets({ maxBatches: 10 }); } catch {}
        }
        let picked = initialPicked;
        if (autoExpand && picked.length < targetCount && !closed && !stopping) {
          progress = {
            done: 0,
            total: targetCount,
            activeExpert: "planner",
            stage: "expanding_questions",
            stageLabel: "2/4 选题总编正在结合新图和业务出好题…",
            currentItem: "",
            startedAt
          };
          commit();
          for (let round = 0; round < 2 && picked.length < targetCount && !closed && !stopping; round++) {
            try {
              await suggestQuestions();
              picked = pickQuestions(targetCount);
              state.plan.total = picked.length;
              if (progress) progress.total = picked.length;
              commit();
            } catch (error) {
              if (!picked.length) {
                if (error?.code !== "GEO_STOPPED") {
                  report({ platform: "geo_ai", clickedAt: "" }, /^(GEO|AI|API_KEY|PROVIDER_GATEWAY)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_PLAN_SUGGEST_FAILED", { step: "plan_week_suggest" });
                }
                state.plan.message = /^(GEO_|AI_|API_KEY_|PROVIDER_GATEWAY_)/.test(String(error?.code || "")) ? error.message : "自动生成问题时遇到异常，请稍后再试或先手动添加问题。";
              }
              break;
            }
          }
        }
        if (picked.length) {
          state.plan.total = picked.length;
          progress = {
            done: 0,
            total: picked.length,
            activeExpert: "visual",
            stage: "allocating_media",
            stageLabel: `3/4 配图导演正在为 ${picked.length} 篇文章分配不重复的高清图…`,
            currentItem: "",
            startedAt
          };
          commit();

          const recentCounts = recentUsedAssetCounts();
          const hardExclude = new Set();
          const eligibleCount = (mediaService?.publicSnapshot?.().assets || []).filter((a) => a.kind === "photo" || a.kind === "video_frame").length;
          const photosPerArticle = expertPlanText && eligibleCount >= picked.length * 5 ? 5 : 4;
          const lockedPools = mediaService?.allocateBatchMediaPools
            ? mediaService.allocateBatchMediaPools(
                picked.map((q) => ({ questionText: q.text, intentGroup: groupOf(q.text, state.brand.regions) })),
                { recentUsedAssetCounts: recentCounts, hardExcludeAssetIds: hardExclude, photosPerArticle }
              )
            : picked.map(() => []);
          for (const pool of lockedPools) {
            for (const ph of pool) if (ph?.refId) hardExclude.add(ph.refId);
          }

          const activePlatforms = [...new Set(publishingAccounts().map((a) => a.platform).filter((id) => PLATFORM_PERSONAS[id]))];
          const personaPool = activePlatforms.length > 1
            ? activePlatforms
            : Object.keys(PLATFORM_PERSONAS);
          const explicitPersona = p?.platformPersona && PLATFORM_PERSONAS[p.platformPersona] ? PLATFORM_PERSONAS[p.platformPersona] : null;
          const allSiblings = picked.map((q) => q.text);

          const resultsByIndex = new Array(picked.length).fill(null);
          let firstError = null;
          const concurrency = Math.min(3, picked.length);
          let cursor = 0;

          progress = {
            done: 0,
            total: picked.length,
            activeExpert: "writer",
            stage: "writing_articles",
            stageLabel: `4/4 四位专家正在合作写稿与精排（已完成 0/${picked.length} 篇）`,
            currentItem: picked[0]?.text || "",
            startedAt
          };
          commit();

          const runWorker = async () => {
            while (cursor < picked.length && !closed && !stopping) {
              const idx = cursor++;
              const question = picked[idx];
              const locked = lockedPools[idx] || [];
              const lockedSet = new Set(locked.map((lp) => lp.refId));
              const excludedForThis = new Set([...hardExclude].filter((id) => !lockedSet.has(id)));
              const persona = explicitPersona || PLATFORM_PERSONAS[personaPool[idx % personaPool.length]] || PLATFORM_PERSONAS.toutiao;
              const siblingQuestions = allSiblings.filter((_, sIdx) => sIdx !== idx);

              const execWrite = () => writeFor(question, {
                lockedPhotos: locked,
                platformPersona: persona,
                siblingQuestions,
                excludedAssetIds: excludedForThis,
                onStage: (expertKey, detailText) => {
                  if (progress) {
                    progress.activeExpert = expertKey;
                    progress.currentItem = detailText;
                    emit();
                  }
                }
              });

              try {
                let article;
                try {
                  article = await execWrite();
                } catch (err) {
                  if (err?.code === "AI_RATE_LIMITED" && !closed && !stopping) {
                    await new Promise((r) => setTimeout(r, 1500 + (idx % 4) * 600));
                    if (closed || stopping) return;
                    article = await execWrite();
                  } else {
                    throw err;
                  }
                }
                resultsByIndex[idx] = { id: randomUUID(), articleId: article.id, accountId: "", platform: "", due: "" };
                state.plan.items = resultsByIndex.filter(Boolean);
                if (progress) {
                  progress.done++;
                  progress.activeExpert = "critic";
                  progress.stageLabel = `4/4 四位专家正在合作写稿与精排（已完成 ${progress.done}/${picked.length} 篇）`;
                  progress.currentItem = `审校主编已完成《${str(article.title, 22)}》`;
                }
                commit();
              } catch (error) {
                if (!firstError) firstError = error;
                if (error?.code !== "GEO_STOPPED") {
                  report({ platform: "geo_ai", clickedAt: "" }, /^(GEO|AI|API_KEY|PROVIDER_GATEWAY)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_PLAN_WRITE_FAILED", { step: "plan_week" });
                }
              }
            }
          };

          await Promise.allSettled(Array.from({ length: concurrency }, () => runWorker()));
          state.plan.items = resultsByIndex.filter(Boolean);
          if (closed || stopping) {
            state.plan.message = "你点了停下，写好的几篇留着。";
          } else if (firstError) {
            state.plan.message = /^(GEO_|AI_|API_KEY_|PROVIDER_GATEWAY_)/.test(String(firstError?.code || "")) ? firstError.message : "部分文章生成遇到异常，写好的几篇留着。";
          }
        }
        state.plan.status = state.plan.items.length ? "ready" : "stopped";
        if (state.plan.items.length) assignPlan();
      } finally { busy = ""; progress = null; commit(); setImmediate(() => { void pump(); tick(); }); }
    })();
  }
  function setPlanItem(p) {
    const plan = state.plan;
    if (!plan || plan.status !== "ready") throw fail("GEO_PLAN_NONE", "没有等你确认的内容。");
    const item = need(plan.items, p.id, "没有找到这一篇。");
    if (p.remove) { plan.items = plan.items.filter((row) => row !== item); return; }
    const account = activeAccount(String(p.accountId || ""), String(p.platform || ""));
    Object.assign(item, { accountId: account.id, platform: account.platform });
  }
  // One confirmation for the whole week: each article's exact text, its account and its day.
  function confirmPlan() {
    const plan = state.plan;
    if (!plan || plan.status !== "ready" || !plan.items.length) throw fail("GEO_PLAN_NONE", "没有等你确认的内容。");
    const checked = plan.items.map((item) => {
      const article = need(state.articles, item.articleId, "有一篇文章已经删了，请重新排一次。");
      const channel = channels.find((row) => row.id === item.platform);
      if (!Number.isFinite(Date.parse(item.due))) throw fail("GEO_PLAN_DAY_MISSING", `《${article.title}》还没排上哪天发，请重新排一次。`);
      if (!channel?.available) throw fail("GEO_CHANNEL_UNAVAILABLE", `《${article.title}》要发的平台还没开放，请换一个账号。`);
      if (channel.titleLimit && article.title.length > channel.titleLimit) throw fail("GEO_TITLE_TOO_LONG", `《${article.title}》在${channel.name}标题最多 ${channel.titleLimit} 个字，请先改短。`);
      return { item, article, account: resolveAccount(item.accountId, item.platform, { allowPlatformFallback: true, article }) };
    });
    for (const { item, article, account } of checked) {
      if (sentBefore(account, article)) continue;
      state.publications.push({ id: randomUUID(), articleId: article.id, revision: article.revision, title: article.title, platform: item.platform, accountId: account.id, accountLabel: account.label, contentHash: contentHash(article), approved: freezeApproved(article),
        status: "scheduled", dueAt: item.due, planId: plan.id, planItemId: item.id, reason: "", url: "", confirmedAt: stamp(), clickedAt: "", finishedAt: "" });
    }
    Object.assign(plan, { status: "confirmed", confirmedAt: stamp(), message: "" });
    setImmediate(tick);
  }
  // Publish a single ready plan item immediately without waiting for its scheduled day; remaining items stay in the plan.
  function publishPlanItemNow(p = {}) {
    const plan = state.plan;
    if (!plan || plan.status !== "ready") throw fail("GEO_PLAN_NONE", "没有等你确认的内容。");
    const item = need(plan.items, p.id, "没有找到这一篇。");
    const article = need(state.articles, item.articleId, "没有找到这篇文章。");
    const platform = str(p.platform || item.platform, 40);
    const accountId = str(p.accountId || item.accountId, 80);
    const channel = channels.find((row) => row.id === platform);
    if (!channel?.available) throw fail("GEO_CHANNEL_UNAVAILABLE", `《${article.title}》要发的平台还没开放，请换一个账号。`);
    if (channel.titleLimit && article.title.length > channel.titleLimit) throw fail("GEO_TITLE_TOO_LONG", `《${article.title}》在${channel.name}标题最多 ${channel.titleLimit} 个字，请先改短。`);
    const account = resolveAccount(accountId, platform, { allowPlatformFallback: true, article });
    if (publishedToday(account.id) >= PUBLISH_DAILY_LIMIT) throw fail("GEO_PUBLISH_LIMIT", `这个账号今天已发满 ${PUBLISH_DAILY_LIMIT} 篇，请换一个账号或按排期明天发。`);
    let added = 0;
    if (!sentBefore(account, article)) {
      state.publications.push({
        id: randomUUID(),
        articleId: article.id,
        revision: article.revision,
        title: article.title,
        platform: account.platform,
        accountId: account.id,
        accountLabel: account.label,
        contentHash: contentHash(article),
        approved: freezeApproved(article),
        status: "queued",
        planId: plan.id,
        planItemId: item.id,
        reason: "",
        url: "",
        confirmedAt: stamp(),
        clickedAt: "",
        finishedAt: ""
      });
      added = 1;
    }
    plan.items = plan.items.filter((row) => row.id !== item.id);
    if (plan.items.length === 0) state.plan = null;
    setImmediate(() => void pump());
    return { added };
  }
  function discardPlan() {
    if (!state.plan || state.plan.status === "confirmed") throw fail("GEO_PLAN_NONE", "没有等你确认的内容。");
    if (state.plan.status === "writing") throw fail("GEO_BUSY", "正在写，先点停下。");
    state.plan = null;
  }
  // Every minute while the software is open: at most one due article is handed to the publisher at a time.
  function tick() {
    if (closed || busy) return;
    const now = clock(), hour = new Date(now).getHours();
    let changed = false;
    for (const item of state.publications) if (item.status === "scheduled" && now - Date.parse(item.dueAt) > STALE_AFTER) {
      Object.assign(item, { status: "cancelled", reason: "过了一周还没发出（这段时间软件没开着），这次取消了。要发请重新确认。", finishedAt: stamp() });
      changed = true;
    }
    if (hour >= publishHours[0] && hour < publishHours[1] && state.pausedDay !== dayOf(stamp())) {
      const list = accountList();
      for (const item of state.publications) {
        if (item.status === "scheduled" && !list.some((acc) => acc.id === item.accountId)) {
          const fallback = list.find((acc) => acc.platform === item.platform && acc.status === "active");
          if (fallback) { item.accountId = fallback.id; item.accountLabel = fallback.label; changed = true; }
        }
      }
      const active = new Set(list.filter((account) => account.status === "active").map((account) => account.id));
      // After days with the software closed, overdue articles go out one by one with a gap per account, not in a burst.
      const recent = (accountId) => state.publications.some((row) => row.accountId === accountId && row.finishedAt && now - Date.parse(row.finishedAt) < PUBLISH_GAP);
      const due = state.publications.filter((item) => item.status === "scheduled" && Date.parse(item.dueAt) <= now && active.has(item.accountId) && publishedToday(item.accountId) < PUBLISH_DAILY_LIMIT && !recent(item.accountId))
        .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0];
      if (due) { due.status = "queued"; changed = true; }
    }
    if (changed) { commit(); setImmediate(() => void pump()); }
    else recheck();
  }
  async function pump() {
    if (busy || closed) return;
    const next = state.publications.find((item) => item.status === "queued");
    if (!next) return;
    busy = "publish"; stopping = false; current = next;
    let finish;
    running = new Promise((resolve) => { finish = resolve; });
    try {
      // A look-up still has the account's window: publishing waits for it rather than find the account busy.
      if (checking) await checking.catch(() => {});
      for (let item = next; item && !closed && !stopping; item = state.publications.find((row) => row.status === "queued")) {
        current = item;
        await publishOne(item);
      }
    } finally { busy = ""; current = null; commit(); finish(); }
  }
  // The page as it stopped goes to the diagnostics only; the publication record keeps no picture.
  const report = (item, code, evidence) => {
    try { onFailure({ platform: item.platform, code, step: evidence?.step || "unknown", clicked: Boolean(item.clickedAt), pageUrl: evidence?.pageUrl || "", screenshot: evidence?.screenshot || "", notices: evidence?.notices || [], ...(evidence?.domProbe ? { domProbe: evidence.domProbe } : {}) }); }
    catch { /* Diagnostics never change the publication. */ }
  };
  async function publishOne(item) {
    const article = state.articles.find((row) => row.id === item.articleId);
    if (!article || contentHash(article) !== item.contentHash) return Object.assign(item, { status: "cancelled", reason: "文章改过了，这次发布已取消，请重新确认。", finishedAt: stamp() });
    if (publishedToday(item.accountId) >= PUBLISH_DAILY_LIMIT) {
      if (item.dueAt) return Object.assign(item, { status: "scheduled", reason: `这个账号今天已发 ${PUBLISH_DAILY_LIMIT} 篇，明天接着发。` });
      return Object.assign(item, { status: "cancelled", reason: `这个账号今天已发 ${PUBLISH_DAILY_LIMIT} 篇，明天再发，避免被平台当成灌水。`, finishedAt: stamp() });
    }
    Object.assign(item, { status: "running", reason: "" }); commit();
    let release;
    try {
      release = accounts.lease(item.accountId);
      const isRichApproved = Boolean(
        item.approved?.richStructured
        || (Array.isArray(item.approved?.mediaSlots) && item.approved.mediaSlots.length > 0)
        || item.approved?.table
        || item.approved?.chart
      );
      let richPayload = null;
      if (isRichApproved) {
        const approvedSlots = Array.isArray(item.approved?.mediaSlots) ? item.approved.mediaSlots : [];
        for (const slot of approvedSlots) {
          if (slot?.kind === "chart" || slot?.kind === "table_card") await mediaService.ensureRasterized(slot.assetId);
        }
        richPayload = buildPublishPayload({
          article: item.approved,
          platform: item.platform,
          resolveAssetFile: mediaService.resolveAssetFile,
          strictMedia: true
        });
      }
      const result = await adapter.publish({ platform: item.platform, profileDir: accounts.profileDir(item.accountId), title: item.approved.title, body: item.approved.body, richPayload, aiWritten: false,
        shouldStop: () => closed || stopping,
        onDetail: (detail) => { item.detail = str(detail, 200); commit(); },
        beforeClick: () => { item.clickedAt = stamp(); commit(); } });
      const reported = REPORT_STATUSES.includes(result?.status) ? result.status : "unknown";
      // A failure after the click stays unknown, unless the platform's own list said it was turned down.
      const status = reported === "failed" && item.clickedAt && !result?.confirmed ? "unknown" : reported;
      // Sohu and Baijiahao always answer "submitted, please check" after a normal submit: that is not a fault.
      // Only a publish the platform never confirmed carries the page with it, and only that one is reported.
      if (status === "unknown" && result?.evidence) report(item, "GEO_RESULT_UNCONFIRMED", result.evidence);
      Object.assign(item, { status, url: /^https?:\/\//.test(result?.url || "") ? str(result.url, 3000) : "", reason: str(result?.reason, 500), finishedAt: stamp() });
      if (status === "public") succeed("geo_publish");
    } catch (error) {
      // The account's window is in use (signing in again, refreshing): nothing was clicked, so a scheduled article just waits.
      const waitable = !item.clickedAt && item.dueAt && error.code === "SOCIAL_ACCOUNT_BUSY";
      if (error.code !== "GEO_STOPPED" && !waitable) report(item, /^GEO_/.test(String(error.code || "")) ? error.code : "GEO_UNEXPECTED", error.evidence);
      if (error.code === "GEO_LOGIN_REQUIRED") accounts.markSignedOut?.(item.accountId);
      if (item.clickedAt) Object.assign(item, { status: "unknown", reason: "已经点了发布，但之后出了问题。软件会去平台后台查，不会重发。", finishedAt: stamp() });
      // A scheduled article that never reached the button keeps its confirmation: after the user signs in again,
      // or the next day when the user stopped it.
      else if (item.dueAt && error.code === "GEO_LOGIN_REQUIRED") Object.assign(item, { status: "scheduled", reason: "账号要重新扫码登录，登录后接着发。" });
      else if (waitable) Object.assign(item, { status: "scheduled", reason: "这个账号正在用（比如在重新登录），稍后接着发。" });
      else if (item.dueAt && error.code === "GEO_STOPPED") Object.assign(item, { status: "scheduled", reason: "你点了停下，明天接着发。" });
      else Object.assign(item, { status: "failed", reason: /^(GEO|SOCIAL)_/.test(String(error.code || "")) ? error.message : "这次没发出去，可以再试一次。", finishedAt: stamp() });
    } finally { release?.(); delete item.detail; commit(); }
  }
  // An article whose click was never confirmed is looked up on the platform's own list in a window nobody sees, so
  // the customer is never asked whether it went out (user 2026-12-01: 结果软件自己判断). Nothing is ever published again.
  let checking = null;
  const checkDueAt = (item) => {
    const n = item.checks || 0;
    return Date.parse(item.clickedAt) + (n < CHECK_AFTER.length ? CHECK_AFTER[n] : CHECK_AFTER[CHECK_AFTER.length - 1] + (n - CHECK_AFTER.length + 1) * DAY);
  };
  const MAX_CONCURRENT_RECHECKS = 3;
  function recheck() {
    if (closed || busy || checking || typeof adapter?.check !== "function") return;
    const now = clock(), list = accountList(), active = new Set(list.filter((account) => account.status === "active").map((account) => account.id));
    for (const row of state.publications) {
      if ((row.status === "unknown" || row.status === "reviewing") && !list.some((acc) => acc.id === row.accountId)) {
        const fallback = list.find((acc) => acc.platform === row.platform && acc.status === "active");
        if (fallback) { row.accountId = fallback.id; row.accountLabel = fallback.label; }
      }
    }
    const due = state.publications.filter((row) => (row.status === "unknown" || row.status === "reviewing") && row.clickedAt && active.has(row.accountId)
      && !row.lookupEnded && (!row.retryAt || Date.parse(row.retryAt) <= now) && checkDueAt(row) <= now);
    // An account whose window is in use (signing in, publishing) waits; the others are looked up meanwhile.
    // At most one due publication per distinct accountId is leased in a batch so same-account checks stay serialized across ticks.
    const batch = [], seenAccounts = new Set();
    for (const row of due) {
      if (seenAccounts.has(row.accountId)) continue;
      try {
        const release = accounts.lease(row.accountId);
        seenAccounts.add(row.accountId);
        batch.push({ item: row, release });
        if (batch.length >= MAX_CONCURRENT_RECHECKS) break;
      } catch { /* the next one */ }
    }
    if (!batch.length) return;
    checking = Promise.allSettled(batch.map(async ({ item, release }) => {
      let result;
      try { result = await adapter.check({ platform: item.platform, profileDir: accounts.profileDir(item.accountId), title: item.approved?.title || item.title, clickedAtMs: Date.parse(item.clickedAt) }); }
      catch { report(item, "GEO_RECHECK_EXCEPTION", { step: "recheck" }); result = { status: "unchecked" }; }
      finally { release?.(); }
      if (!closed) settleChecked(item, result);
    })).finally(() => {
      if (!closed) commit();
      checking = null;
    });
  }
  function settleChecked(item, result) {
    const now = stamp(), url = /^https?:\/\//.test(result?.url || "") ? str(result.url, 3000) : item.url;
    // Signed out: looked up again as soon as the account is signed in, not a step later in the schedule.
    if (result?.status === "signed_out") { accounts.markSignedOut?.(item.accountId); return Object.assign(item, { reason: "账号要重新扫码登录，登录后软件接着查。" }); }
    const age = clock() - Date.parse(item.clickedAt);
    // The software cannot read this platform's list: the person settles it on the record.
    if (result?.status === "unsupported") return Object.assign(item, { lookupEnded: true, reason: str(item.reason, 500) });
    // A link another record already has is that record's article (two publications of the same title).
    const taken = url && url !== item.url && state.publications.some((row) => row.id !== item.id && row.url === url);
    const status = taken ? "unchecked" : result?.status;
    // Nothing could be read (a check, a slow page, the same title twice): it does not use up the schedule, it is
    // tried again in half an hour, and after a week the person settles it.
    if (!["public", "failed", "reviewing", "missing"].includes(status)) {
      return Object.assign(item, { retryAt: new Date(clock() + 30 * 60_000).toISOString(), ...(age >= CHECK_FOR ? { lookupEnded: true } : {}) });
    }
    Object.assign(item, { checks: (item.checks || 0) + 1, checkedAt: now, retryAt: "" });
    if (status === "public") { Object.assign(item, { status: "public", url, reason: "软件在平台后台找到了这篇，已公开。", finishedAt: now }); succeed("geo_publish"); return item; }
    if (status === "failed") { Object.assign(item, { status: "failed", reason: str(result.reason, 500) || "平台没有通过这篇。", finishedAt: now }); report(item, "GEO_PUBLISH_REJECTED", { step: "recheck" }); return item; }
    if (status === "reviewing") Object.assign(item, { status: "reviewing", url, reason: str(result.reason, 500) || "平台还在审核，软件会再查。" });
    if (status === "missing") {
      item.misses = (item.misses || 0) + 1;
      item.firstMissAt ||= now;
      // Missing from a list that reached back to the click, twice, an hour apart, and six hours on.
      if (item.misses >= GONE_MISSES && clock() - Date.parse(item.firstMissAt) >= 60 * 60_000 && age >= GONE_AFTER) {
        Object.assign(item, { status: "failed", reason: "平台后台没有这篇，没发出去。可以重新发。", finishedAt: now });
        // Clicked and never listed: the publishing steps may have gone wrong, so it is reported like any failed publish.
        return report(item, "GEO_NOT_LISTED", { step: "check" });
      }
    }
    // A week of look-ups without a result: the person settles it on the record.
    if (age >= CHECK_FOR) item.lookupEnded = true;
  }
  // The person settles a record only where the software cannot: a platform whose list it cannot read, or a week of
  // look-ups without a result (review 2026-12-02); and records settled by hand before 2026-12-02.
  function resolvePublication(p) {
    const item = need(state.publications, p.id, "没有找到这条发布记录。");
    if (item.status !== "unknown" && item.status !== "reviewing") throw fail("GEO_PUBLICATION_SETTLED", "这条记录已经有结果了。");
    if (!["public", "failed"].includes(p.outcome)) throw fail("GEO_PUBLICATION_OUTCOME", "结果不对。");
    Object.assign(item, { status: p.outcome, reason: p.outcome === "public" ? "你确认已发出。" : "你确认没有发出。", url: /^https?:\/\//.test(p.url || "") ? str(p.url, 3000) : item.url, finishedAt: stamp() });
    if (p.outcome === "public") succeed("geo_publish");
  }
  function cancelScheduled(p) {
    const item = need(state.publications, p.id, "没有找到这条发布记录。");
    if (item.status !== "scheduled") throw fail("GEO_PUBLICATION_SETTLED", "这篇已经不在计划里了。");
    Object.assign(item, { status: "cancelled", reason: "你取消了这一篇。", finishedAt: stamp() });
  }
  function publishScheduledNow(p = {}) {
    const item = need(state.publications, p.id, "没有找到这条发布记录。");
    if (item.status !== "scheduled") throw fail("GEO_PUBLICATION_SETTLED", "这篇已经不在待发排期里了。");
    const article = need(state.articles, item.articleId, "这篇文章已经删了，无法发布。");
    if (contentHash(article) !== item.contentHash) throw fail("GEO_ARTICLE_CHANGED", "文章改过了，请打开文章重新确认发布。");
    const account = resolveAccount(item.accountId, item.platform, { allowPlatformFallback: true, article });
    if (publishedToday(account.id) >= PUBLISH_DAILY_LIMIT) throw fail("GEO_PUBLISH_LIMIT", `这个账号今天已发满 ${PUBLISH_DAILY_LIMIT} 篇，请明天再发。`);
    delete item.dueAt;
    Object.assign(item, { status: "queued", reason: "", confirmedAt: stamp() });
    setImmediate(() => void pump());
  }
  function retryFailedPublish(p = {}) {
    const requeueOne = (item, extraForAccount = 0) => {
      if (item.status !== "failed") throw fail("GEO_PUBLICATION_SETTLED", "只有确认没发出去的记录才能重新发布；结果不明或审核中的记录不能重发。");
      const article = need(state.articles, item.articleId, "这篇文章已经删了，无法重新发布。");
      const platform = str(p.platform || item.platform, 40);
      const accountId = str(p.accountId || item.accountId, 80);
      const channel = channels.find((row) => row.id === platform);
      if (!channel?.available) throw fail("GEO_CHANNEL_UNAVAILABLE", `《${article.title}》要发的平台还没开放，请换一个账号。`);
      if (channel.titleLimit && article.title.length > channel.titleLimit) throw fail("GEO_TITLE_TOO_LONG", `《${article.title}》在${channel.name}标题最多 ${channel.titleLimit} 个字，请先改短。`);
      const account = resolveAccount(accountId, platform, { allowPlatformFallback: true, article });
      if (publishedToday(account.id) + extraForAccount >= PUBLISH_DAILY_LIMIT) throw fail("GEO_PUBLISH_LIMIT", `这个账号今天已发满 ${PUBLISH_DAILY_LIMIT} 篇，请换一个账号或明天再发。`);
      if (sentBefore(account, article)) throw fail("GEO_ALREADY_SENT", "这篇文章已经发到这个账号或正在等待平台结果，不能重复发送。");
      delete item.dueAt;
      delete item.lookupEnded;
      delete item.checks;
      delete item.misses;
      delete item.firstMissAt;
      delete item.retryAt;
      Object.assign(item, {
        revision: article.revision,
        title: article.title,
        platform: account.platform,
        accountId: account.id,
        accountLabel: account.label,
        contentHash: contentHash(article),
        approved: freezeApproved(article),
        status: "queued",
        reason: "",
        url: "",
        confirmedAt: stamp(),
        clickedAt: "",
        finishedAt: ""
      });
      return account.id;
    };

    if (p.articleId && !p.id) {
      const targetArticleId = str(p.articleId, 80);
      const seenAcc = new Set();
      const extraByAcc = new Map();
      let retried = 0;
      for (let i = state.publications.length - 1; i >= 0; i--) {
        const row = state.publications[i];
        if (row.articleId !== targetArticleId) continue;
        if (seenAcc.has(row.accountId)) continue;
        seenAcc.add(row.accountId);
        if (row.status !== "failed") continue;
        try {
          const accId = requeueOne(row, extraByAcc.get(row.accountId) || 0);
          extraByAcc.set(accId, (extraByAcc.get(accId) || 0) + 1);
          retried += 1;
        } catch {
          // Skip accounts already public via another row, signed out, or at daily limit.
        }
      }
      if (retried > 0) setImmediate(() => void pump());
      return { retried };
    }

    if (p.allFailed === true) {
      const seenPairs = new Set();
      const extraByAcc = new Map();
      let retried = 0;
      for (let i = state.publications.length - 1; i >= 0; i--) {
        const item = state.publications[i];
        const pair = `${item.articleId}|${item.accountId}`;
        if (seenPairs.has(pair)) continue;
        seenPairs.add(pair);
        if (item.status !== "failed") continue;
        try {
          const accId = requeueOne(item, extraByAcc.get(item.accountId) || 0);
          extraByAcc.set(accId, (extraByAcc.get(accId) || 0) + 1);
          retried += 1;
        } catch {
          // Skip items whose article was deleted, account logged out, or daily limit reached.
        }
      }
      if (retried > 0) setImmediate(() => void pump());
      return { retried };
    }

    const item = need(state.publications, p.id, "没有找到这条发布记录。");
    requeueOne(item);
    setImmediate(() => void pump());
    return { retried: 1 };
  }
  function republishAfterPlatformDelete(p = {}) {
    const item = need(state.publications, p.id, "没有找到这条发布记录。");
    if (item.status !== "public") throw fail("GEO_PUBLICATION_SETTLED", "只有已公开发布且你已在平台手动删除的文章，才能用此功能重发。");
    const article = need(state.articles, item.articleId, "这篇文章已经删了，无法重新发布。");
    const channel = channels.find((row) => row.id === item.platform);
    if (!channel?.available) throw fail("GEO_CHANNEL_UNAVAILABLE", `《${article.title}》要发的平台还没开放。`);
    if (channel.titleLimit && article.title.length > channel.titleLimit) throw fail("GEO_TITLE_TOO_LONG", `《${article.title}》在${channel.name}标题最多 ${channel.titleLimit} 个字，请先改短。`);
    const account = resolveAccount(item.accountId, item.platform, { allowPlatformFallback: true, article });
    const sameDaySlot = item.clickedAt && dayOf(item.clickedAt) === dayOf(stamp()) ? 1 : 0;
    if (publishedToday(account.id) - sameDaySlot >= PUBLISH_DAILY_LIMIT) {
      throw fail("GEO_PUBLISH_LIMIT", `这个账号今天已发满 ${PUBLISH_DAILY_LIMIT} 篇，请换一个账号或明天再发。`);
    }
    Object.assign(item, { status: "cancelled", reason: "你确认已在平台删除旧稿，重新发布。", clickedAt: "", finishedAt: stamp() });
    state.publications.push({
      id: randomUUID(),
      articleId: article.id,
      revision: article.revision,
      title: article.title,
      platform: account.platform,
      accountId: account.id,
      accountLabel: account.label,
      contentHash: contentHash(article),
      approved: freezeApproved(article),
      status: "queued",
      reason: "",
      url: "",
      confirmedAt: stamp(),
      clickedAt: "",
      finishedAt: ""
    });
    setImmediate(() => void pump());
    return { queued: 1 };
  }

  // Each logged-in assistant is asked every chosen question in turn; an assistant whose account needs signing
  // in again or shows a check stops being asked this round, the others go on.
  function checkVisibility(p) {
    if (busy) throw fail("GEO_BUSY", "上一件事还没做完，请稍等。");
    if (!state.brand.name) throw fail("GEO_BRAND_REQUIRED", "请先填好公司名称。");
    const askers = p.accountId ? [accountList().find((item) => item.id === p.accountId && engines.includes(item.platform) && item.status === "active")].filter(Boolean)
      : engines.map((engine) => accountList().find((item) => item.platform === engine && item.status === "active")).filter(Boolean);
    if (!askers.length) throw fail("GEO_ACCOUNT_REQUIRED", p.accountId ? "这个账号还没登录，请先扫码。" : "还没有登录可以查的 AI，先扫码登录豆包、千问、DeepSeek 或元宝。");
    const questions = Array.isArray(p.questionIds) ? state.questions.filter((item) => p.questionIds.includes(item.id)) : state.questions;
    if (!questions.length) throw fail("GEO_QUESTION_REQUIRED", Array.isArray(p.questionIds) ? "请选择要查的问题。" : "还没有问题，先加几个客户会问的问题。");
    const seenAskers = new Set();
    const uniqueAskers = askers.filter((account) => {
      if (seenAskers.has(account.id)) return false;
      seenAskers.add(account.id);
      return true;
    });
    const perEngine = Math.max(1, Math.floor(MAX_ASKS / uniqueAskers.length)), chosen = questions.slice(0, perEngine);
    busy = "visibility"; progress = { done: 0, total: chosen.length * uniqueAskers.length }; stopping = false;
    emit();
    running = (async () => {
      try {
        await Promise.allSettled(uniqueAskers.map(async (account) => {
          if (closed || stopping) return;
          let release;
          try {
            release = accounts.lease(account.id);
            for (const question of chosen) {
              if (closed || stopping) break;
              const run = { id: randomUUID(), questionId: question.id, question: question.text, engine: account.platform, accountId: account.id, status: "running", brandName: state.brand.name, startedAt: stamp(), finishedAt: "" };
              state.visibilityRuns.push(run); commit();
              try {
                const result = await adapter.ask({ engine: account.platform, profileDir: accounts.profileDir(account.id), question: question.text, shouldStop: () => closed || stopping });
                if (!str(result?.answer)) throw fail("GEO_ANSWER_EMPTY", "没有读到回答，可以再查一次。");
                Object.assign(run, { status: "completed", answer: str(result.answer, 20_000), ...classifyVisibility({ answer: result.answer, references: result.references, brand: state.brand, articles: state.articles, publications: state.publications }) });
                succeed("geo_check");
              } catch (error) {
                if (error.code === "GEO_LOGIN_REQUIRED") accounts.markSignedOut?.(account.id);
                if (error?.code !== "GEO_STOPPED" && error?.code !== "SOCIAL_ACCOUNT_BUSY") {
                  report({ platform: account.platform, clickedAt: "" }, /^(GEO|SOCIAL)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_CHECK_FAILED", { step: "visibility_check" });
                }
                Object.assign(run, { status: "failed", reason: /^(GEO|SOCIAL)_/.test(String(error.code || "")) ? error.message : "这次没查成，可以再查一次。" });
                if (/LOGIN|VERIFY/.test(String(error.code))) { run.finishedAt = stamp(); progress.done = Math.min(progress.total, progress.done + 1); commit(); break; }
              }
              run.finishedAt = stamp(); progress.done = Math.min(progress.total, progress.done + 1); commit();
            }
          } catch (error) {
            if (error?.code !== "GEO_STOPPED" && error?.code !== "SOCIAL_ACCOUNT_BUSY") {
              report({ platform: account.platform, clickedAt: "" }, /^(GEO|SOCIAL)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_CHECK_FAILED", { step: "visibility_check" });
            }
            state.visibilityRuns.push({ id: randomUUID(), question: chosen[0].text, engine: account.platform, accountId: account.id, status: "failed", reason: /^(GEO|SOCIAL)_/.test(String(error.code || "")) ? error.message : "这次没查成，可以再查一次。", startedAt: stamp(), finishedAt: stamp() });
          } finally { release?.(); }
        }));
      } finally {
        if (state.visibilityRuns.length > KEEP_RUNS) state.visibilityRuns = state.visibilityRuns.slice(-KEEP_RUNS);
        busy = ""; progress = null; commit(); setImmediate(() => { void pump(); tick(); });
      }
    })();
  }
  function recordVisibility(p) {
    if (!state.brand.name) throw fail("GEO_BRAND_REQUIRED", "请先填好公司名称。");
    const engine = str(p.engine, 40) || "doubao";
    if (!engines.includes(engine)) throw fail("GEO_CHANNEL_UNAVAILABLE", "这个 AI 还没接入。");
    let question;
    if (p.questionId) {
      question = need(state.questions, p.questionId, "没有找到这个问题。");
    } else {
      const text = str(p.question, 200);
      if (!text) throw fail("GEO_QUESTION_REQUIRED", "请先选择或填写问题。");
      question = state.questions.find((item) => item.text === text) || { id: "", text };
    }
    const answer = str(p.answer, 20_000);
    if (!answer) throw fail("GEO_ANSWER_EMPTY", "请粘贴 AI 的回答内容。");
    const now = stamp();
    const run = {
      id: randomUUID(),
      questionId: question.id,
      question: question.text,
      engine,
      accountId: "manual",
      source: "manual",
      status: "completed",
      brandName: state.brand.name,
      answer,
      ...classifyVisibility({ answer, references: Array.isArray(p.references) ? p.references : null, brand: state.brand, articles: state.articles, publications: state.publications }),
      startedAt: now,
      finishedAt: now
    };
    state.visibilityRuns.push(run);
    if (state.visibilityRuns.length > KEEP_RUNS) state.visibilityRuns = state.visibilityRuns.slice(-KEEP_RUNS);
    succeed("geo_check");
    return run;
  }
  function addInquiry(p) {
    state.inquiries.push({ id: randomUUID(), at: stamp(), via: INQUIRY_VIA.includes(p.via) ? p.via : "其他", from: INQUIRY_FROM.includes(p.from) ? p.from : "不记得", note: str(p.note, 500) });
    if (state.inquiries.length > 2000) state.inquiries = state.inquiries.slice(-2000);
  }

  function backfillArticlesWithoutLibraryMedia() {
    for (const article of state.articles) {
      const currentSlots = Array.isArray(article.mediaSlots) ? article.mediaSlots : [];
      if (!currentSlots.some((s) => s.kind === "library")) {
        const preservedAi = currentSlots.filter((s) => s.kind === "ai");
        const bound = mediaService.autoBindArticleMedia(article, { usedAssetCounts: recentUsedAssetCounts(article.id) });
        if (bound.length) {
          const merged = [...bound, ...preservedAi.map((s) => ({ ...s, role: bound.some((b) => b.role === "hero") ? "inline" : s.role }))].slice(0, MAX_MEDIA_SLOTS);
          article.mediaSlots = merged;
          article.revision = (article.revision || 1) + 1;
          article.updatedAt = stamp();
          voidQueued(article);
        }
      }
    }
  }
  async function selectMediaFolder(p = {}) {
    let dir = str(p.folderPath, 1000);
    if (!dir) {
      if (typeof chooseMediaFolder !== "function") throw fail("GEO_MEDIA_PICKER_UNAVAILABLE", "当前环境无法打开文件夹选择窗口。");
      dir = str(await chooseMediaFolder(), 1000);
      if (!dir) return;
    }
    await mediaService.scanFolder(dir, { protectedIds: protectedAssetIds(), onPrivacyBlocked: purgePrivacyBlockedSlots });
    backfillArticlesWithoutLibraryMedia();
  }
  async function importMediaFiles(p = {}) {
    let files = Array.isArray(p.filePaths) ? p.filePaths : [];
    if (!files.length) {
      if (typeof chooseMediaFiles !== "function") throw fail("GEO_MEDIA_PICKER_UNAVAILABLE", "当前环境无法打开文件选择窗口。");
      files = await chooseMediaFiles();
      if (!Array.isArray(files) || !files.length) return;
    }
    await mediaService.importFiles(files, { sourceKind: "files", protectedIds: protectedAssetIds(), onPrivacyBlocked: purgePrivacyBlockedSlots });
    backfillArticlesWithoutLibraryMedia();
  }
  async function syncMainLibrary() {
    let synced = false;
    if (typeof mediaService.syncContentEngineLibrary === "function") {
      const snap = await mediaService.syncContentEngineLibrary({ protectedIds: protectedAssetIds(), autoVision: true, onPrivacyBlocked: purgePrivacyBlockedSlots }).catch(() => null);
      if (snap && (snap.sources || []).some((s) => s.kind === "main_library" && s.count > 0)) synced = true;
    }
    if (!synced) {
      if (typeof listMainLibraryPaths !== "function") throw fail("GEO_MAIN_LIBRARY_UNAVAILABLE", "主素材库服务暂不可用，请直接关联文件夹或导入素材。");
      const paths = await listMainLibraryPaths();
      if (!Array.isArray(paths) || !paths.length) throw fail("GEO_MAIN_LIBRARY_EMPTY", "软件主素材库里还没有可用照片或视频，请先导入或关联文件夹。");
      await mediaService.importFiles(paths, { sourceKind: "main_library", protectedIds: protectedAssetIds(), onPrivacyBlocked: purgePrivacyBlockedSlots });
    }
    backfillArticlesWithoutLibraryMedia();
  }
  async function refreshMediaFolder() {
    await mediaService.refreshAllSources({ protectedIds: protectedAssetIds(), onPrivacyBlocked: purgePrivacyBlockedSlots });
  }
  async function indexMediaVision() {
    await mediaService.indexUnanalyzedAssets({ maxBatches: 16, manual: true, onPrivacyBlocked: purgePrivacyBlockedSlots });
  }
  function removeMediaSource(p = {}) {
    if (!str(p.id, 80)) throw fail("GEO_ACTION_INVALID", "未指定要移除的素材来源。");
    mediaService.removeSource(str(p.id, 80), { protectedIds: protectedAssetIds() });
  }
  async function generateArticleSceneImage(p = {}) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    const existingAiSlots = (article.mediaSlots || []).filter((s) => s.kind === "ai");
    const prevJob = state.imageJobs[article.id];
    const unsettled = prevJob && ["outcome_unknown", "submitting", "polling"].includes(prevJob.status);
    // Idempotency guard: if an unconfirmed job has no taskId, require explicit forceNew before charging again.
    if (unsettled && !prevJob.taskId && p.forceNew !== true) {
      throw fail("GEO_AI_IMAGE_UNKNOWN", "上次补景生图未确认结果，为防重复扣费没有自动重发；如确认重新生成请再点一次「确认重新生成」。");
    }
    const resumeTaskId = unsettled && prevJob.taskId && p.forceNew !== true ? prevJob.taskId : "";
    if (!resumeTaskId && existingAiSlots.length >= 1 && p.replaceExisting !== true) {
      throw fail("GEO_AI_IMAGE_LIMIT", "每篇文章最多配 1 张 AI 场景补位图，如需更换请点「重新生成补景图」。");
    }
    const defaultPrompt = (article.imagePrompts || []).find((ip) => ip.aiScenePrompt)?.aiScenePrompt
      || `${state.brand.services || article.title} commercial scene`;
    const sceneHint = str(p.sceneHint, 400) || defaultPrompt;
    const asset = await mediaService.generateSceneSupplement({
      sceneHint,
      existingTaskId: resumeTaskId,
      onPersistJob: (patch) => {
        state.imageJobs[article.id] = { ...(state.imageJobs[article.id] || {}), ...patch, updatedAt: stamp() };
        save(); emit();
      }
    });
    const otherSlots = (article.mediaSlots || []).filter((s) => s.kind !== "ai");
    const role = otherSlots.some((s) => s.role === "hero") ? "inline" : "hero";
    const nextSlots = [
      ...otherSlots,
      {
        slotId: "slot_ai_scene",
        role,
        afterSection: Math.min(1, Math.max(0, (article.sections?.length || 1) - 1)),
        kind: "ai",
        assetId: asset.id,
        caption: str(p.caption, 140) || `${article.title.slice(0, 16)}应用实景示意`
      }
    ].slice(0, MAX_MEDIA_SLOTS);
    saveArticle({
      id: article.id,
      title: article.title,
      body: article.body,
      sections: article.sections,
      summary: article.summary,
      table: article.table,
      chart: article.chart,
      charts: article.charts,
      faq: article.faq,
      mediaSlots: nextSlots,
      coverMode: article.coverMode
    });
  }

  function removeQuestions(p = {}) {
    const before = state.questions.length;
    if (Array.isArray(p.ids)) {
      const drop = new Set(p.ids.map((x) => str(x, 80)).filter(Boolean));
      state.questions = state.questions.filter((item) => !drop.has(item.id));
    } else if (p.mode === "unused") {
      const keep = new Set([
        ...state.articles.map((a) => a.questionId).filter(Boolean),
        ...state.visibilityRuns.filter((r) => r.mentioned === true || r.rank === "top").map((r) => r.questionId).filter(Boolean)
      ]);
      state.questions = state.questions.filter((item) => keep.has(item.id));
    } else if (p.mode === "all") {
      state.questions = [];
    }
    const validIds = new Set(state.questions.map((item) => item.id));
    if (Array.isArray(state.plannedQuestionIds)) {
      state.plannedQuestionIds = state.plannedQuestionIds.filter((id) => validIds.has(id));
    }
    return { removed: before - state.questions.length };
  }

  const quick = {
    "save-brand": saveBrand,
    "add-questions": (p) => addQuestions(p.text, { freshBatch: Boolean(p?.prioritize) }),
    "remove-question": (p) => {
      state.questions = state.questions.filter((item) => item.id !== p.id);
      if (Array.isArray(state.plannedQuestionIds)) state.plannedQuestionIds = state.plannedQuestionIds.filter((id) => id !== p.id);
    },
    "remove-questions": removeQuestions,
    "add-article": addArticle,
    "save-article": saveArticle,
    "rebind-article-media": rebindArticleMedia,
    "copy-wechat-article": copyWechatArticle,
    "remove-media-source": removeMediaSource,
    "remove-article": removeArticle,
    "remove-articles": removeArticles,
    "confirm-publish": confirmPublish,
    "resolve-publication": resolvePublication,
    "cancel-scheduled": cancelScheduled,
    "publish-scheduled-now": publishScheduledNow,
    "retry-failed-publish": retryFailedPublish,
    "republish-after-delete": republishAfterPlatformDelete,
    "check-visibility": checkVisibility,
    "record-visibility": recordVisibility,
    "plan-week": planWeek,
    "set-plan-item": setPlanItem,
    "publish-plan-item-now": publishPlanItemNow,
    "confirm-plan": confirmPlan,
    "discard-plan": discardPlan,
    "add-inquiry": addInquiry,
    "remove-inquiry": (p) => { state.inquiries = state.inquiries.filter((item) => item.id !== p.id); },
    "resume-schedule": () => { state.pausedDay = ""; setImmediate(tick); },
    "retry-ai": (p) => { const entry = need(state.ledger, p.id, "没有找到这条记录。"); if (entry.status !== "outcome_unknown") throw fail("GEO_AI_SETTLED", "这条记录已经有结果了。"); entry.status = "abandoned"; },
    stop: () => {
      // Stopping a publish holds today's scheduled articles until tomorrow; one-off confirmations not started are dropped.
      if (busy === "publish" && state.publications.some((item) => item.status === "scheduled" || (item.status === "queued" && item.dueAt) || (item === current && item.dueAt))) state.pausedDay = dayOf(stamp());
      stopping = true;
      for (const item of state.publications) if (item.status === "queued") {
        if (item.dueAt) item.status = "scheduled";
        else Object.assign(item, { status: "cancelled", reason: "你点了停下，这篇没有发。", finishedAt: stamp() });
      }
      adapter?.stop?.();
    }
  };
  const slow = {
    "suggest-questions": { fn: suggestQuestions, busyKind: "writing" },
    "write-article": { fn: writeArticle, busyKind: "writing" },
    "write-from-idea": { fn: writeFromIdea, busyKind: "writing" },
    "choose-media-folder": { fn: selectMediaFolder, busyKind: "media" },
    "import-media-files": { fn: importMediaFiles, busyKind: "media" },
    "sync-main-library": { fn: syncMainLibrary, busyKind: "media" },
    "refresh-media-folder": { fn: refreshMediaFolder, busyKind: "media" },
    "index-media-vision": { fn: indexMediaVision, busyKind: "media" },
    "generate-scene-image": { fn: generateArticleSceneImage, busyKind: "imaging" }
  };
  async function dispatch(action, payload = {}) {
    if (closed) throw fail("GEO_CLOSED", "GEO 已关闭。");
    if (action === "status") return snapshot();
    if (action === "get-asset-previews") {
      const ids = Array.isArray(payload?.assetIds) ? payload.assetIds.slice(0, 20) : [];
      const previews = {};
      for (const rawId of ids) {
        const id = str(rawId, 80);
        if (!id) continue;
        const pv = mediaService.resolveAssetPreview?.(id);
        if (pv?.dataUrl) previews[id] = pv;
      }
      return { ...snapshot(), result: { previews } };
    }
    if (quick[action]) { const result = quick[action](payload); commit(); return { ...snapshot(), result }; }
    if (!slow[action]) throw fail("GEO_ACTION_INVALID", "不支持这个操作。");
    if (busy) throw fail("GEO_BUSY", "上一件事还没做完，请稍等。");
    busy = slow[action].busyKind; emit();
    try { await slow[action].fn(payload); }
    finally { busy = ""; commit(); setImmediate(() => { void pump(); tick(); }); }
    return snapshot();
  }
  // A week cut off mid-way never got its accounts and days: hand them out now, the same way a finished week does.
  if (state.plan?.status === "ready" && state.plan.items.some((item) => !item.due)) { assignPlan(); save(); }
  const timer = scheduleEveryMs > 0 ? setInterval(tick, scheduleEveryMs) : null;
  timer?.unref?.();
  const first = scheduleEveryMs > 0 ? setTimeout(tick, Math.min(15_000, scheduleEveryMs)) : null;
  first?.unref?.();
  return { dispatch, snapshot, tick, isBusy: () => Boolean(busy), emit, async dispose() { closed = true; stopping = true; clearInterval(timer); clearTimeout(first); adapter?.stop?.(); await running.catch(() => {}); await checking?.catch(() => {}); adapter?.dispose?.(); } };
}

module.exports = { createGeoWorkbench, classifyVisibility, computeStats, groupOf, AI_DAILY_LIMIT, PUBLISH_DAILY_LIMIT, WEEK_SIZE };
