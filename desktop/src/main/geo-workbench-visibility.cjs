// How a check is counted: whether an answer really names the company, whether a cited page is one of the company's own
// published articles, and the numbers the home page shows. No network, no disk: everything comes from the records.
const DAY = 86_400_000;
const str = (value, max = 4000) => String(value ?? "").trim().slice(0, max);
const ENGINES = [{ id: "doubao", name: "豆包" }, { id: "qianwen", name: "千问" }, { id: "deepseek", name: "DeepSeek" }, { id: "yuanbao", name: "元宝" }];

// Where a cited page lives, by the address the AI linked to.
const SOURCES = [[/toutiao\.com|toutiaocdn|snssdk\.com/, "今日头条"], [/douyin\.com|iesdouyin\.com/, "抖音"], [/zhihu\.com/, "知乎"], [/baijiahao\.baidu\.com|mbd\.baidu\.com/, "百家号"],
  [/sohu\.com/, "搜狐"], [/mp\.weixin\.qq\.com|weixin\.qq\.com/, "公众号"], [/csdn\.net/, "CSDN"], [/163\.com/, "网易"], [/baike\.baidu\.com/, "百度百科"], [/baidu\.com/, "百度"], [/qq\.com/, "腾讯"],
  [/bilibili\.com/, "B站"], [/xiaohongshu\.com/, "小红书"], [/sina\.com\.cn|sina\.cn|weibo\.com/, "新浪"], [/36kr\.com/, "36氪"], [/chinanews\.com/, "中新网"], [/ifeng\.com/, "凤凰网"], [/people\.com\.cn/, "人民网"], [/xinhuanet\.com|news\.cn/, "新华网"]];
function sourceOf(url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return { domain: "", source: "" }; }
  const found = SOURCES.find(([pattern]) => pattern.test(host));
  return { domain: host, source: found ? found[1] : host.replace(/^www\./, "") };
}
// Only a source that is that platform counts for it: 公众号 is not 搜狐, 抖音 is not 头条, 百度百科 is not 百家号.
const SOURCE_PLATFORMS = { 今日头条: "toutiao", 知乎: "zhihu", 百家号: "baijiahao", 搜狐: "sohu", 搜狐号: "sohu", 公众号: "wechat_mp" };
const channelOfSource = (source) => SOURCE_PLATFORMS[str(source)] || "";
const platformOfSource = (source) => channelOfSource(source) || "web";

// One article has several addresses (phone page, share link, tracking parameters): the platform and the article's own
// number identify it. A page of no known shape is compared by its address without the fragment and tracking parameters.
const TRACKING = /^(utm_|spm$|scm$|pvid$|wid$|share_|from$|bst$)/i;
function articleKey(raw) {
  let url;
  try { url = new URL(raw); } catch { return ""; }
  if (!/^https?:$/.test(url.protocol)) return "";
  const host = url.hostname.toLowerCase(), on = (domain) => host === domain || host.endsWith(`.${domain}`);
  let id;
  if (on("toutiao.com") && (id = url.pathname.match(/^\/(?:(?:item|article|group)\/|[ai])(\d+)\/?$/)?.[1])) return `toutiao:${id}`;
  if (on("zhihu.com") && (id = url.pathname.match(/^\/p\/(\d+)\/?$/)?.[1])) return `zhihu:${id}`;
  if (host === "baijiahao.baidu.com" && url.pathname === "/s" && (id = url.searchParams.get("id")) && /^\d+$/.test(id)) return `baijiahao:${id}`;
  // 搜狐: /a/<article>_<account>.
  if (on("sohu.com") && (id = url.pathname.match(/^\/a\/(\d+)(?:_\d+)?\/?$/)?.[1])) return `sohu:${id}`;
  if (host === "mp.weixin.qq.com") {
    const at = (name) => url.searchParams.get(name);
    if (at("__biz") && at("mid")) return `wechat_mp:${at("__biz")}:${at("mid")}:${at("idx") || "1"}`;
    if ((id = url.pathname.match(/^\/s\/([\w-]+)\/?$/)?.[1])) return `wechat_mp:${id}`;
  }
  url.hash = "";
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  return url.href.replace(/^https?:\/\//, "").replace(/\/$/, "");
}

// ---- Whether an answer names the company ----
const NAME = "\u0001", OTHER = "\u0002";
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FOUND = "(?:找到|查到|搜到|搜索到|检索到|查询到|获取到|见到|看到|发现)", NOT = "(?:没有能?|没能?|未能?|并未|暂未|尚未|无法|不能)", INFO = "(?:信息|资料|记录|报道|介绍|内容|结果|数据|线索)";
const FILLER = "(?:任何|关于|有关|与|和|对|到|「|“|\"|『|《|\\s|明确|直接|公开|可靠|相关|更多|具体|详细|权威|足够|的|可查|可验证|网络|官方)*";
// Not finding one detail (its price, its phone) is not the same as not knowing the company.
const DETAIL = "(?:报价|价格|费用|电话|地址|门店|联系方式|评价)";
// "没有找到<name>的公开信息", "<name>暂无公开资料", "搜索结果里没有提到<name>"… name the company without knowing it.
const UNKNOWN = [
  new RegExp(`${NOT}(?:在[^，。；]{0,14})?${FOUND}${FILLER}(?:(?:叫做?|名为|名叫|一家)${FILLER})*${NAME}(?![^，。；]{0,8}${DETAIL})`),
  new RegExp(`${NAME}[^。！？；]{0,24}?${NOT}(?:在[^，。；]{0,14})?(?:${FOUND}|核实|确认|查证)(?:(?!${DETAIL})[^，。；]){0,12}${INFO}`),
  new RegExp(`(?:暂无|没有|缺乏|缺少|查无|无)${FILLER}${NAME}(?:」|”|"|』|》|\\s)*(?:这家|这个|公司|品牌|企业|的)*${FILLER}${INFO}`),
  new RegExp(`${NAME}(?:」|”|"|』|》|\\s)*(?:这家|这个|公司|品牌|企业|目前|的|在网上|网上)*(?:暂无|没有|缺乏|缺少|查无)${FILLER}${INFO}`),
  new RegExp(`(?:没有|没|未|并未|暂未)(?:直接|明确)?(?:出现|提到|提及|包含|收录|列出)${FILLER}${NAME}`),
  new RegExp(`${NAME}(?:」|”|"|』|》|\\s)*(?:没有|未|并未|暂未)(?:被)?(?:出现|收录|提到|提及|列入)`),
  new RegExp(`(?:没有?听说过|未听说过|并?不(?:了解|熟悉|认识))${FILLER}${NAME}`)
];
const CONDITIONAL = /(?:如果|若|假如|要是)[^，。；]*$/;
// After saying it knows nothing, an answer often asks to check the name: that is not a recommendation either.
const CHECK_NAME = new RegExp(`(?:核实|确认|核对|检查|提供|补充|告诉我|询问)[^，。；]{0,14}${NAME}|${NAME}[^，。；]{0,10}(?:全称|名称是否|写法|是否正确|是否准确|是不是)`);

// Every place the answer names the company, longest name first so 甲乙 inside 甲乙超市 is one place, not two.
function findMentions(answer, names) {
  const plain = String(answer || "").replace(/\*\*|__/g, "");
  const wanted = [...new Set((names || []).map((name) => str(name, 200)).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!wanted.length) return { plain, places: [] };
  const pattern = new RegExp(wanted.map(escapeRe).join("|"), "giu");
  const places = [...plain.matchAll(pattern)].map((match) => {
    const at = match.index, end = at + match[0].length;
    const before = plain.slice(0, at).split(/[。！？!?\n]/).at(-1), after = plain.slice(end).split(/[。！？!?\n]/)[0];
    const sentence = `${before.replace(pattern, OTHER)}${NAME}${after.replace(pattern, OTHER)}`.replace(/,/g, "，").replace(/;/g, "；");
    const unknown = UNKNOWN.some((rule) => { const hit = rule.exec(sentence); return hit && !CONDITIONAL.test(sentence.slice(0, hit.index)); });
    return { at, end, name: wanted.find((name) => name.toLowerCase() === match[0].toLowerCase()) || match[0], unknown, asksToCheck: CHECK_NAME.test(sentence) };
  });
  const anyUnknown = places.some((place) => place.unknown);
  return { plain, places: places.map(({ asksToCheck, ...place }) => ({ ...place, unknown: place.unknown || (anyUnknown && asksToCheck) })) };
}
// The first item of a numbered recommendation list counts as first place; anywhere else is a mention.
function firstItemRange(text) {
  const lines = String(text).split("\n"), first = lines.findIndex((line) => /^\s*(?:1\s*[.、．)）]|一[、.．]|①)/.test(line));
  if (first < 0) return null;
  const next = lines.findIndex((line, index) => index > first && /^\s*(?:2\s*[.、．)）]|二[、.．]|②)/.test(line));
  const start = lines.slice(0, first).join("\n").length, stop = next < 0 ? first + 3 : next;
  return [start, lines.slice(0, stop).join("\n").length];
}
function readMention(answer, names) {
  const { plain, places } = findMentions(answer, names), real = places.filter((place) => !place.unknown);
  const seen = new Set(), range = firstItemRange(plain);
  const hits = real.filter((place) => !seen.has(place.name) && seen.add(place.name)).map((place) => ({ name: place.name, snippet: plain.slice(Math.max(0, place.at - 50), place.end + 80) }));
  const top = Boolean(range) && real.some((place) => place.at >= range[0] && place.at < range[1]);
  return { named: places.length > 0, mentioned: real.length > 0, rank: !real.length ? "none" : top ? "top" : "mention", hits };
}

// ---- Which cited pages are this company's own articles ----
function ownArticles(articles, publications) {
  const byKey = new Map(), byTitle = new Map();
  for (const item of publications || []) if (item.status === "public") { const key = articleKey(item.url); if (key && !byKey.has(key)) byKey.set(key, item.articleId || null); }
  for (const item of articles || []) if (item.title && !byTitle.has(item.title.toLowerCase())) byTitle.set(item.title.toLowerCase(), item.id);
  return { byKey, byTitle };
}
function associate(ref, own) {
  const key = articleKey(ref.url);
  if (key && own.byKey.has(key)) return { association: "confirmed", articleId: own.byKey.get(key) };
  const similar = own.byTitle.get(str(ref.title).toLowerCase());
  return similar ? { association: "suspected", articleId: similar } : { association: "unmatched", articleId: null };
}
// Whether an answer names the company, whether first, and which cited pages are this company's published articles.
function classifyVisibility({ answer = "", references, brand, articles, publications }) {
  const { hits, mentioned, rank } = readMention(answer, [brand.name, ...(brand.aliases || [])]), own = ownArticles(articles, publications);
  return { hits, mentioned, rank, referenceStatus: Array.isArray(references) ? "extracted" : "unknown", references: (references || []).map((ref) => {
    const url = /^https?:\/\//.test(ref.url || "") ? str(ref.url, 3000) : "";
    return { title: str(ref.title, 1000), url, ...sourceOf(url), ...associate({ title: ref.title, url }, own) };
  }) };
}
// A link learnt after the check (审核 passed later, link filled in) makes an earlier citation the company's own. Only ever
// upwards: a citation confirmed before stays, even when its article has since been removed. Returns the questions touched.
function relinkReferences(state) {
  const own = ownArticles(state.articles, state.publications), touched = new Set();
  const order = { unmatched: 0, suspected: 1, confirmed: 2 };
  for (const run of state.visibilityRuns) for (const ref of run.references || []) {
    const next = associate(ref, own);
    if (order[next.association] <= (order[ref.association] || 0)) continue;
    Object.assign(ref, next);
    touched.add(run.questionId || "");
  }
  return touched;
}
// The company's names were changed: every saved answer is read again with them, so adding a name finds the earlier
// answers that used it. A record made for another main name keeps counting that name too.
function rereadMentions(state) {
  for (const run of state.visibilityRuns) {
    if (run.status !== "completed" || !run.answer) continue;
    const { mentioned, rank, hits } = readMention(run.answer, [run.brandName, state.brand.name, ...(state.brand.aliases || [])]);
    Object.assign(run, { mentioned, rank, hits });
  }
}
// Records from before 2026-12-22 counted "没有找到<公司>" as a mention: read again from the saved answer.
function recheckMentions(state) {
  let changed = 0;
  for (const run of state.visibilityRuns) {
    if (run.status !== "completed" || !run.mentioned || !run.answer) continue;
    const read = readMention(run.answer, [run.brandName, state.brand.name, ...(state.brand.aliases || [])]);
    if (!read.named || read.mentioned) continue;
    Object.assign(run, { mentioned: false, rank: "none", hits: [] });
    changed += 1;
  }
  return changed;
}

// ---- The numbers ----
const DEFAULT_ENGINE_APPETITE = {
  doubao: { primaryPlatform: "toutiao", primaryName: "今日头条", subLabel: "搜狐号" },
  qianwen: { primaryPlatform: "baijiahao", primaryName: "百家号", subLabel: "知乎" },
  deepseek: { primaryPlatform: "zhihu", primaryName: "知乎", subLabel: "搜狐号" },
  yuanbao: { primaryPlatform: "sohu", primaryName: "搜狐号", subLabel: "今日头条" }
};
const CHANNEL_DISPLAY_NAME = { toutiao: "今日头条", zhihu: "知乎", baijiahao: "百家号", sohu: "搜狐号", wechat_mp: "微信公众号" };
const at = (run) => Date.parse(run.finishedAt || run.startedAt || "") || 0;
const engineOf = (run) => run.engine || "doubao";
// The same question put to the same assistant. By its words: a question deleted and added again is the same question,
// and so is one that differs only in punctuation or 的/得.
const questionKey = (text) => str(text).toLowerCase().replace(/[\s\p{P}]/gu, "").replace(/[得地]/gu, "的");
const pairOf = (run) => `${questionKey(run.question) || run.questionId || ""}|${engineOf(run)}`;
// Asking one question five times is one result, the latest, not five.
function latestPerPair(runs) {
  const latest = new Map();
  for (const run of runs) { const key = pairOf(run), held = latest.get(key); if (!held || at(held) <= at(run)) latest.set(key, run); }
  return latest;
}
function computeEngineAppetites(pool) {
  const out = {};
  for (const { id } of ENGINES) {
    const def = DEFAULT_ENGINE_APPETITE[id], channels = new Map(), sources = new Map();
    let total = 0;
    for (const run of pool) if (engineOf(run) === id) for (const ref of run.references || []) {
      if (!ref?.source) continue;
      total += 1;
      sources.set(ref.source, (sources.get(ref.source) || 0) + 1);
      const channel = channelOfSource(ref.source);
      if (channel) channels.set(channel, (channels.get(channel) || 0) + 1);
    }
    if (!channels.size) { out[id] = { engineId: id, primaryPlatform: def.primaryPlatform, primaryName: def.primaryName, primaryShare: 0, subLabel: def.subLabel, hasData: false }; continue; }
    const share = (count) => Math.round(count / total * 100);
    const [primaryPlatform, count] = [...channels].sort((a, b) => b[1] - a[1])[0];
    const other = [...sources].filter(([name]) => channelOfSource(name) !== primaryPlatform).sort((a, b) => b[1] - a[1])[0];
    out[id] = { engineId: id, primaryPlatform, primaryName: CHANNEL_DISPLAY_NAME[primaryPlatform], primaryShare: share(count), subLabel: other ? `${other[0]} ${share(other[1])}%` : def.subLabel, hasData: true };
  }
  return out;
}
// Thirteen weekly rates over one fixed set of question + assistant, so a change is a change in the answers and not in
// what was asked. A question not asked that week keeps its last answer for up to four weeks (a round covers only part
// of a long list). A week sharing less than half of this set is left empty.
const WEEKS = 13, CARRY = 28 * DAY;
function computeTrend(done, questions, now) {
  const current = new Set(questions.flatMap((question) => ENGINES.flatMap(({ id }) => [`${questionKey(question.text)}|${id}`, `${question.id}|${id}`])));
  const weeks = [];
  for (let back = 0; back < WEEKS; back++) {
    const end = now - back * 7 * DAY, start = end - 7 * DAY;
    if (!done.some((run) => at(run) > start && at(run) <= end)) continue;
    const held = latestPerPair(done.filter((run) => at(run) <= end && (at(run) > start || (at(run) > end - CARRY && current.has(pairOf(run))))));
    weeks.push({ index: WEEKS - 1 - back, held });
  }
  const trend = Array(WEEKS).fill(null);
  if (!weeks.length) return { trend, trendPairs: 0 };
  const enough = Math.max(1, weeks[0].held.size / 2), drawn = [];
  let pairs = [...weeks[0].held.keys()];
  for (const week of weeks) {
    const shared = pairs.filter((key) => week.held.has(key));
    if (shared.length < enough) continue;
    pairs = shared;
    drawn.push(week);
  }
  for (const { index, held } of drawn) trend[index] = Math.round(pairs.filter((key) => held.get(key).mentioned).length / pairs.length * 100);
  return { trend, trendPairs: pairs.length };
}
// The last seven days per assistant, the weekly rates, the company's own articles any assistant cited, where the
// assistants look, and this month's inquiries.
function computeStats(state, now) {
  const done = state.visibilityRuns.filter((run) => run.status === "completed");
  const recent = [...latestPerPair(done.filter((run) => at(run) > now - 7 * DAY)).values()];
  const engines = ENGINES.map(({ id }) => { const runs = recent.filter((run) => engineOf(run) === id); return { id, asked: runs.length, mentioned: runs.filter((run) => run.mentioned).length, top: runs.filter((run) => run.rank === "top").length }; });
  const articlesBy = (association) => new Set(done.flatMap((run) => (run.references || []).filter((ref) => ref.association === association && ref.articleId).map((ref) => ref.articleId)));
  const cited = articlesBy("confirmed"), suspected = [...articlesBy("suspected")].filter((id) => !cited.has(id));
  const pool = recent.length ? recent : [...latestPerPair(done.slice(-200)).values()], counts = new Map();
  for (const run of pool) for (const ref of run.references || []) if (ref.source) counts.set(ref.source, (counts.get(ref.source) || 0) + 1);
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  const sources = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => ({ name, share: Math.round(count / total * 100) }));
  const byWords = latestPerPair(done), byId = new Map();
  for (const run of done) if (run.questionId) { const key = `${run.questionId}|${engineOf(run)}`, held = byId.get(key); if (!held || at(held) <= at(run)) byId.set(key, run); }
  const latestOf = (question, id) => [byId.get(`${question.id}|${id}`), byWords.get(`${questionKey(question.text)}|${id}`)].filter(Boolean).sort((a, b) => at(b) - at(a))[0];
  const questions = Object.fromEntries(state.questions.map((question) => [question.id, ENGINES.map(({ id }) => { const run = latestOf(question, id); return run ? run.rank || (run.mentioned ? "mention" : "none") : ""; })]));
  const month = new Date(now), monthStart = new Date(month.getFullYear(), month.getMonth(), 1).getTime();
  const inquiries = state.inquiries.filter((item) => Date.parse(item.at) >= monthStart);
  return { asked: recent.length, mentioned: recent.filter((run) => run.mentioned).length, top: recent.filter((run) => run.rank === "top").length, engines, ...computeTrend(done, state.questions, now), cited: cited.size, suspected: suspected.length, sources, questions, engineAppetites: computeEngineAppetites(pool),
    inquiriesThisMonth: inquiries.length, inquiriesFromAi: inquiries.filter((item) => ["豆包", "千问", "DeepSeek", "元宝"].includes(item.from)).length };
}
// Least recently asked first, never asked before all, so a list longer than one round is covered round by round. A
// failed try counts as asked: a question that always fails must not keep the others waiting.
function leastRecentlyAsked(questions, runs) {
  const last = new Map();
  for (const run of runs) if (run.questionId) last.set(run.questionId, Math.max(last.get(run.questionId) || 0, at(run)));
  return [...questions].sort((a, b) => (last.get(a.id) || 0) - (last.get(b.id) || 0));
}

module.exports = { ENGINES, questionKey, CHANNEL_DISPLAY_NAME, DEFAULT_ENGINE_APPETITE, articleKey, sourceOf, channelOfSource, platformOfSource, readMention, classifyVisibility, relinkReferences, recheckMentions, rereadMentions, computeStats, leastRecentlyAsked };
