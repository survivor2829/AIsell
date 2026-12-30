const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { promptRef, withoutPromptTokens } = require("../shared/prompt-ref.cjs");
const {
  MAX_MEDIA_SLOTS,
  PLATFORM_TITLE_SAFE_LIMITS,
  intentFrameworkForGroup,
  applyEditorialCriticPass,
  computeArticleTimeAnchor,
  synthesizeFallbackCharts,
  normalizeStructuredArticle,
  renderChartSvg,
  renderTableSvg,
  parseModelJsonObject,
  buildWechatInlineHtml,
  buildPublishPayload,
  fetchPublicWinnerPage,
  inspectWinnerPageHtml,
  createGeoMediaService
} = require("./geo-rich-media.cjs");
const { ENGINES, CHANNEL_DISPLAY_NAME, DEFAULT_ENGINE_APPETITE, articleKey, channelOfSource, platformOfSource, classifyVisibility, relinkReferences, recheckMentions, rereadMentions, computeStats, leastRecentlyAsked, questionKey } = require("./geo-workbench-visibility.cjs");
const { CORE_LIMIT, ARCHIVE_LIMIT, normalizeTrack, autoStep, remainingPairs, trackView } = require("./geo-workbench-track.cjs");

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
// A published article whose link is not known is looked up for its link alone, a few times: without the link a
// citation of it cannot be recognised.
const LINK_TRIES = 3, LINK_GAP = 6 * 3_600_000, LINK_FOR = 30 * DAY;
const PLATFORM_ORDER = ["toutiao", "zhihu", "baijiahao", "sohu"];
const INQUIRY_VIA = ["电话", "微信", "抖音私信", "上门", "其他"];
const INQUIRY_FROM = ["豆包", "千问", "DeepSeek", "元宝", "抖音", "搜公司名", "其他", "不记得"];
// Customers' questions, easiest to win first: a place and a product before a bare "which brand is best".
const GROUPS = ["本地", "场景", "价格", "选购", "售后", "大词"];
const PLATFORM_PERSONAS = {
  toutiao: { id: "toutiao", label: "头条·豆包短快体", instruction: "今日头条（豆包信源）：标题 ≤26 字直击痛点或算账冲突，极短段落快节奏现场纪实，正文约 750 到 1050 字。" },
  zhihu: { id: "zhihu", label: "知乎·DeepSeek深度体", instruction: "知乎（DeepSeek/千问信源）：问题拆解式标题，深度逻辑论证与横向参数/模式对比，正文约 1100 到 1450 字。" },
  baijiahao: { id: "baijiahao", label: "百家号·千问直答体", instruction: "百家号（百度/千问长尾信源）：直白搜索词标题，客观评测指南与清晰步骤编号，正文约 850 到 1150 字。" },
  sohu: { id: "sohu", label: "搜狐·元宝实证体", instruction: "搜狐号（元宝/豆包信源）：一手实训/探厂落地复盘叙事与避坑拆解，结构清晰有场景锚点，正文约 950 到 1300 字。" },
  wechat_mp: { id: "wechat_mp", label: "公众号·元宝实证体", instruction: "公众号/搜狐（元宝信源）：一手实训/探厂落地复盘叙事与避坑清单，正文约 950 到 1300 字。" }
};
const PERSONA_ROTATION = ["toutiao", "zhihu", "baijiahao", "sohu"];
const ALL_TARGET_PLATFORMS = ["toutiao", "baijiahao", "sohu", "zhihu", "wechat_mp"];
const TITLE_SAFE_LIMITS = PLATFORM_TITLE_SAFE_LIMITS || { toutiao: 28, baijiahao: 30, wechat_mp: 32, sohu: 36, zhihu: 40 };
const PLATFORM_DISPLAY = { toutiao: "今日头条", baijiahao: "百家号", sohu: "搜狐号", zhihu: "知乎", wechat_mp: "微信公众号" };
const PLATFORM_ENGINES = {
  toutiao: ["doubao", "yuanbao"],
  zhihu: ["deepseek", "qianwen"],
  baijiahao: ["qianwen", "doubao"],
  sohu: ["yuanbao", "doubao"],
  wechat_mp: ["yuanbao", "doubao"]
};
const DEFAULT_SEC_PER_ARTICLE = 85;

function fixBrandOcrTypos(text) {
  return String(text || "")
    .replace(/(?<![A-Za-z])A1(?=\s*(?:中台|短视频|智能|获客|客服|系统))/gu, "AI")
    .replace(/(?<![A-Za-z])A(?=\s*短视频)/gu, "AI");
}

function distillBrandVoice(rawVoice) {
  const raw = fixBrandOcrTypos(str(rawVoice, 4000));
  if (!raw) return "";
  const sloganRe = /行业好市多|击穿行业底价|杀出一条活路|开拓[^，。！？\n]{2,12}未来|授之以渔还授之以鱼|弯道超车|一站式赋能/u;
  const contactRe = /(?:https?:\/\/|www\.|(?<!\d)1[3-9]\d{9}(?!\d)|加微信|扫码领取|免费试用链接)/iu;
  const lines = raw.split(/\r?\n+/u)
    .map((line) => line.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, "").replace(/https?:\/\/\S+/gu, "").trim())
    .filter((line) => line && line.length >= 4 && !contactRe.test(line));
  const kept = [];
  for (const line of lines) {
    const sentences = line.split(/(?<=[。！？；])/u).map((s) => s.trim()).filter(Boolean);
    const cleanSentences = sentences.filter((s) => !sloganRe.test(s));
    if (cleanSentences.length) kept.push(cleanSentences.join(""));
  }
  return str(kept.join("\n"), 3200);
}

function buildHeroCoverSceneBrief(article, questionText, intentGroup) {
  const text = `${questionText || ""} ${article?.title || ""}`;
  if (/无人机|高空|幕墙|外墙|飞手/u.test(text)) {
    return "Wide 16:9 architectural documentary shot of a modern glass-facade commercial office building exterior in clean morning daylight, realistic urban skyline, crisp clean glass reflections, calm professional atmosphere, no agricultural farmland, no text";
  }
  if (/割草|草坪|园林|绿化/u.test(text)) {
    return "Wide 16:9 candid documentary photo of a neat modern commercial campus lawn in soft natural daylight, trimmed green grass beside concrete walkways, calm real-world property environment, no people posing, no text";
  }
  if (/工厂|车间|仓库|物流|干扫|木屑|粉尘/u.test(text)) {
    return "Wide 16:9 candid documentary photograph of a spacious modern Chinese manufacturing workshop and warehouse aisle with clean grey epoxy flooring, neat pallet racks, overhead skylight lighting, realistic industrial atmosphere, no posed models, no text";
  }
  if (/酒店|商场|商超|物业|地库|车库|保洁/u.test(text) || intentGroup === "场景") {
    return "Wide 16:9 candid documentary photograph of a bright modern commercial shopping mall atrium or clean office building lobby corridor with reflective stone flooring in natural daylight, realistic architectural depth, calm unposed atmosphere, no text";
  }
  return "Wide 16:9 candid documentary photograph of a clean modern commercial equipment showroom and practical training hall with spacious epoxy floor, neutral daylight, realistic orderly business space, no posed models, no logos, no text";
}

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
const EVENT_SESSION_RE = /第\s*[0-9一二三四五六七八九十百]+\s*[期届场批]/u;
const EVENT_ACTIVITY_RE = /展训营|实训营|研学营|交流会|公开课|发布会|培训现场|探厂|展会|沙龙|峰会|座谈会/u;
const EVENT_WORD_RE = /展训营|实训营|研学营|交流会|公开课|发布会|培训|展会|探厂|沙龙|峰会|座谈会/u;
const PROMO_OR_META_RE = /我想生成|帮我写|帮我生成|写一篇|宣传|推广一下|举办得多么|多么成功|多么完美|多么热烈|反响多么|反响热烈|反响火爆|圆满成功|完美收官|好评如潮|爆满|盛况空前|史无前例|之类的|这个就是我们现在|这就是我们现在/u;

function stripBrandNamesFromText(text, brand = {}) {
  let out = String(text || "");
  const names = [brand?.name, ...(Array.isArray(brand?.aliases) ? brand.aliases : [])]
    .map((n) => str(n, 40))
    .filter((n) => n && n.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    out = out.split(name).join("");
  }
  return out.replace(/\s{2,}/gu, " ").trim();
}

function extractDistinctCategoryLabels(text) {
  const s = String(text || "");
  const out = [];
  const groundMatch = s.match(/清洁机器人|商用清洁设备|洗地机|扫地机|工业清扫|清扫车/u);
  if (groundMatch) out.push(groundMatch[0]);
  if (/清洁无人机|清洗无人机|高空无人机|无人机/u.test(s)) {
    out.push(/清洁无人机|清洗无人机|高空|幕墙|外墙/u.test(s) ? "清洁无人机" : "无人机");
  }
  const quadMatch = s.match(/机器狗|四足机器人/u);
  if (quadMatch) out.push(quadMatch[0]);
  const serviceBotMatch = s.match(/巡检机器人|配送机器人|迎宾机器人|具身机器人/u);
  if (serviceBotMatch) out.push(serviceBotMatch[0]);
  const mowerMatch = s.match(/割草机器人|割草机/u);
  if (mowerMatch) out.push(mowerMatch[0]);
  if (/AI短视频|短视频获客/iu.test(s)) out.push("AI短视频");
  return [...new Set(out)];
}

function deriveLocalIdeaAlignment(ideaText, brand = {}) {
  const raw = str(ideaText, 2000).replace(/\s+/g, " ");
  if (EVENT_SESSION_RE.test(raw) || EVENT_ACTIVITY_RE.test(raw)) {
    const sessionTag = (raw.match(EVENT_SESSION_RE)?.[0] || "").replace(/\s+/g, "");
    const eventWord = (raw.match(EVENT_WORD_RE)?.[0] || "展训营").replace(/培训现场/u, "培训");
    const rawWithoutBrand = stripBrandNamesFromText(raw, brand);
    const ideaCats = extractDistinctCategoryLabels(rawWithoutBrand);
    const fallbackCats = ideaCats.length ? ideaCats : extractDistinctCategoryLabels(stripBrandNamesFromText(str(brand?.services, 120), brand));
    const category = ideaCats.length === 1 ? ideaCats[0] : (ideaCats.length > 1 ? "" : (fallbackCats[0] || ""));
    const topicName = str(`${sessionTag}${category}${eventWord}`, 16) || "现场实操交流";
    const keywords = [...new Set([sessionTag, ...fallbackCats.slice(0, 3), eventWord, "实操", "现场"].filter((x) => x && x.length >= 2))].slice(0, 6);
    return {
      topicKey: `topic_event_${hash(`${sessionTag}_${category || eventWord}`).slice(0, 10)}`,
      topicName,
      keywords,
      audiences: ["清洁设备经销商", "物业/保洁公司负责人", "想入行的创业者"],
      sellingPoints: ["多款真机现场上手实操", "销售租赁运维账目拆解", "获客与交付实测交流", "现场集中答疑避坑"],
      detailLabel: "现场实况与干货",
      detailHint: "例如：实操天数、展示机型类别、到场同行最关心的问题（没填绝不瞎编）"
    };
  }
  if (/无人机|飞手|高空|幕墙|外墙/u.test(raw)) {
    return {
      topicKey: "topic_drone",
      topicName: "清洁无人机培训",
      keywords: ["无人机", "飞手", "高空", "幕墙", "培训"],
      audiences: ["物业/保洁公司老板", "想学飞接单的个人", "清洁设备同行"],
      sellingPoints: ["真机实飞不摸模型", "含考证流程指导", "本地实训场地可看", "学完可租可买设备"],
      detailLabel: "学费与实操天数",
      detailHint: "例如：实操天数、费用区间、开班时间（没填绝不瞎编）"
    };
  }
  if (/洗地机|地库|车库|手推|驾驶式|环氧地坪/u.test(raw)) {
    return {
      topicKey: "topic_scrubber",
      topicName: "地下车库洗地机",
      keywords: ["洗地机", "地库", "车库", "手推式", "驾驶式"],
      audiences: ["商场/小区物业经理", "保洁外包公司", "工厂园区后勤"],
      sellingPoints: ["先租2个月试效果", "租金可抵购机款", "本地上门售后快", "含常见易损件更换"],
      detailLabel: "租金与试用期",
      detailHint: "例如：月租范围、适合面积、上门演示方式（没填绝不瞎编）"
    };
  }
  if (/渠道|经销商|多品牌|配货|代理|压货/u.test(raw)) {
    return {
      topicKey: "topic_dealer",
      topicName: "渠道商多品牌配货",
      keywords: ["渠道", "经销商", "多品牌", "配货", "展厅"],
      audiences: ["传统清洁设备经销商", "做租赁运维的团队", "刚入行的创业者"],
      sellingPoints: ["多品牌机型一站配齐", "小单代发少压货", "可带客户展厅试机", "共享售后工程师"],
      detailLabel: "合作门槛与政策",
      detailHint: "例如：首批拿货方式、交付周期、返点说明（没填绝不瞎编）"
    };
  }
  if (/扫地机|清扫车|干扫|车间|工厂|仓库|木屑|粉尘/u.test(raw)) {
    return {
      topicKey: "topic_sweeper",
      topicName: "工业车间清扫设备",
      keywords: ["扫地机", "清扫车", "干扫", "车间", "仓库"],
      audiences: ["工厂车间负责人", "仓储物流主管", "保洁外包项目经理"],
      sellingPoints: ["支持现场带粉尘实测", "先租后买降试错", "易损件本地供应快", "按地面材质配刷盘"],
      detailLabel: "设备报价与工期",
      detailHint: "例如：适用面积、参考价、交付天数（没填绝不瞎编）"
    };
  }
  if (/割草|草坪|园林|绿化/u.test(raw)) {
    return {
      topicKey: "topic_mower",
      topicName: "园区割草设备",
      keywords: ["割草", "草坪", "园林", "绿化"],
      audiences: ["园区物业经理", "绿化养护承包方", "景区/学校后勤"],
      sellingPoints: ["先看坡度与面积实测", "含刀片耗材与维保", "可先短期试用", "边界调试上门配合"],
      detailLabel: "覆盖面积与费用",
      detailHint: "例如：日作业面积、租金或报价（没填绝不瞎编）"
    };
  }
  const cleanTitle = raw.replace(/[，。？！、；：,.?!;:\s]+/gu, "");
  const topicName = cleanTitle.slice(0, 8) || str(brand?.name, 8) || "核心业务";
  const stopWords = new Set(["怎么", "如何", "哪个", "哪家", "什么", "可以", "应该", "还是", "到底", "其实", "我们", "你们", "客户", "现在", "很多", "如果", "就是", "不要", "一定", "比较", "非常", "这个", "生成", "宣传", "多么", "成功", "完美", "热烈", "反响", "之类", "举办", "帮我", "想写", "特别"]);
  const sourceText = `${raw} ${str(brand?.services, 120)}`;
  const runs = sourceText.match(/[\u4e00-\u9fa5]{2,}/gu) || [];
  const extracted = [];
  for (const seg of runs) {
    for (let i = 0; i <= seg.length - 2; i++) {
      const bg = seg.slice(i, i + 2);
      if (!stopWords.has(bg) && !extracted.includes(bg)) extracted.push(bg);
      if (extracted.length >= 10) break;
    }
    if (extracted.length >= 10) break;
  }
  const keywords = [...new Set([topicName.slice(0, 4), ...extracted])].filter((x) => x && x.length >= 2).slice(0, 5);
  return {
    topicKey: `topic_${hash(topicName).slice(0, 10)}`,
    topicName,
    keywords,
    audiences: ["准备采购的老板", "现场管事的项目经理", "同行渠道合作伙伴"],
    sellingPoints: ["支持实地考察核验", "方案与交付边界透明", "本地响应与售后及时", "可先小范围试单验证"],
    detailLabel: "价格与交付周期",
    detailHint: "例如：具体费用、周期、适用条件（没填绝不瞎编）"
  };
}

function optimizeUserIdea({
  rawIdea = "",
  originalRawIdea = "",
  brand = {},
  topicName = "",
  keywords = [],
  audience = "",
  sellingPoints = [],
  retrievedPhotos = [],
  folderLabel = ""
} = {}) {
  const inputRaw = str(rawIdea, 2000).replace(/\s+/g, " ").trim();
  const originRaw = str(originalRawIdea || rawIdea, 2000).replace(/\s+/g, " ").trim();
  const combined = `${originRaw} ${topicName} ${(Array.isArray(keywords) ? keywords : []).join(" ")} ${folderLabel}`.trim();
  const sessionTag = (combined.match(EVENT_SESSION_RE)?.[0] || "").replace(/\s+/g, "");
  const isEventRecap = Boolean(sessionTag || EVENT_ACTIVITY_RE.test(originRaw) || EVENT_ACTIVITY_RE.test(topicName));
  const wasPromotionalOrMeta = PROMO_OR_META_RE.test(inputRaw);
  const cleanTopic = stripBrandNamesFromText(topicName, brand);
  const eventWord = (originRaw.match(EVENT_WORD_RE)?.[0] || cleanTopic.match(EVENT_WORD_RE)?.[0] || folderLabel.match(EVENT_WORD_RE)?.[0] || "展训营").replace(/培训现场/u, "培训");
  const primaryCatSource = stripBrandNamesFromText(`${originRaw} ${cleanTopic} ${folderLabel}`, brand);
  const fallbackCatSource = stripBrandNamesFromText(str(brand?.services, 160), brand);
  const primaryCats = extractDistinctCategoryLabels(primaryCatSource);
  const fallbackCats = extractDistinctCategoryLabels(fallbackCatSource);
  const coreCategory = primaryCats.length === 1
    ? primaryCats[0]
    : (primaryCats.length > 1 ? "" : (fallbackCats.length === 1 ? fallbackCats[0] : ""));

  let shortEventTag = "";
  if (isEventRecap) {
    const candidate = `${sessionTag}${coreCategory}${eventWord}`.replace(/\s+/g, "");
    shortEventTag = [...candidate].length <= 13
      ? candidate
      : ([...`${sessionTag}${eventWord}`].length <= 13 ? `${sessionTag}${eventWord}` : [...candidate].slice(0, 13).join(""));
  }

  const factualClauses = inputRaw
    .split(/[。！？!?;；]+/u)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !/^(?:这个|这)就是我们(?:现在)?/u.test(s) || s.length > 18)
    .map((s) => s
      .replace(/^(?:这个|这)就是我们(?:现在)?/u, "")
      .replace(/^(?:我想|我想要|帮我|请帮我|麻烦)?(?:生成|写|做)(?:一篇|一下)?(?:宣传|推广)?(?:我们)?/u, "")
      .replace(/(?:举办得)?多么成功[、，,]?\s*/gu, "")
      .replace(/(?:举办得)?多么完美[、，,]?\s*/gu, "")
      .replace(/(?:客户|现场)?反响(?:多么)?(?:热烈|火爆)[、，,]?\s*/gu, "")
      .replace(/推广一下|吹一下|圆满成功|完美收官|好评如潮|爆满|盛况空前|史无前例/gu, "")
      .replace(/之类的$/u, "")
      .replace(/^[，,、\s]+|[，,、\s]+$/gu, "")
      .trim())
    .filter((s) => s.length >= 6 && !/^(?:我们)?第\s*[0-9一二三四五六七八九十百]+\s*[期届场批](?:培训|展训营)?$/u.test(s));
  const factualCore = factualClauses.join("，");

  const region = str(Array.isArray(brand?.regions) && brand.regions[0] ? brand.regions[0] : "", 20);
  const cleanPoints = (Array.isArray(sellingPoints) ? sellingPoints : []).map((x) => str(x, 24)).filter(Boolean).slice(0, 3);
  const cleanAudience = str(audience, 20) || "同行与业务负责人";

  let optimizedIdea = inputRaw;
  let wasOptimized = false;
  let optimizeNote = "";

  if (isEventRecap && (wasPromotionalOrMeta || [...factualCore].length < 28)) {
    const headline = `${shortEventTag || cleanTopic || "本期实训活动"}${region ? `在${region}` : ""}举办期间，记录${cleanAudience}在现场真实交流与上手实操的过程`;
    const parts = [headline];
    if (cleanPoints.length) parts.push(`重点围绕${cleanPoints.join("、")}展开`);
    if (factualCore && !/^(?:培训|活动)$/u.test(factualCore) && !headline.includes(factualCore)) parts.push(`补充要点：${str(factualCore, 240)}`);
    parts.push("用客观纪实的口吻总结本期现场看到的真实工况、常见疑问和落地核验要点，严禁将不同细分品类的品牌或机型张冠李戴，不使用夸张吹捧或招生促销词");
    optimizedIdea = parts.join("。") + "。";
    wasOptimized = true;
    optimizeNote = "已按公域平台规范，将宣传指令转化为客观现场纪实表述（保留期数与现场主轴，避开易违规限流词）";
  } else if (wasPromotionalOrMeta) {
    const core = stripBrandNamesFromText(factualCore || cleanTopic || "本次业务主题", brand);
    optimizedIdea = `围绕「${core}」，面向${cleanAudience}，用客观平实的实测与核算口径讲清现场核验要点、适用条件和常见踩坑${cleanPoints.length ? `（重点参考：${cleanPoints.join("、")}）` : ""}，避免夸张宣传与促销口号。`;
    wasOptimized = true;
    optimizeNote = "已去除易触发公域限流的宣传指令和主观极限词，转化为客观实用的干货视角";
  }

  let anchorQuestion = "";
  if (isEventRecap && shortEventTag) {
    anchorQuestion = `${shortEventTag}现场实操有哪些一线干货？${str(audience || "同行", 8)}怎么核对落地边界`;
  } else if (!wasOptimized && [...inputRaw].length <= 34) {
    anchorQuestion = inputRaw;
  } else {
    const qTopic = str(stripBrandNamesFromText(cleanTopic || factualCore || "这个方案", brand), 16);
    anchorQuestion = `${qTopic}怎么选更稳妥？实地核验重点看哪几项`;
  }

  return {
    optimizedIdea: str(optimizedIdea, 2000),
    wasOptimized,
    optimizeNote,
    isEventRecap,
    eventAnchor: shortEventTag,
    anchorQuestion: str(anchorQuestion, 40)
  };
}

function normalizeTopicKey(rawKey, fallbackText = "") {
  const clean = str(rawKey, 80).replace(/[^\w\u4e00-\u9fa5_-]/gu, "");
  if (clean && clean.length >= 2) return clean;
  return deriveLocalIdeaAlignment(fallbackText).topicKey;
}

function matchVaultTopic(text, topicVault = null) {
  const topics = topicVault?.topics;
  if (!topics || typeof topics !== "object") return null;
  const raw = str(text, 2000);
  if (!raw) return null;
  const localCfg = deriveLocalIdeaAlignment(raw);
  if (topics[localCfg.topicKey]) return { key: localCfg.topicKey, ...topics[localCfg.topicKey] };
  let best = null;
  let bestScore = 0;
  for (const [key, entry] of Object.entries(topics)) {
    if (!entry || typeof entry !== "object") continue;
    const kws = Array.isArray(entry.keywords) ? entry.keywords : [];
    let score = 0;
    if (entry.topicName && entry.topicName.length >= 2 && raw.includes(entry.topicName)) score += 4;
    for (const kw of kws) {
      if (kw && kw.length >= 2 && raw.includes(kw)) score += 2;
    }
    if (score >= 2 && score > bestScore) {
      bestScore = score;
      best = { key, ...entry };
    }
  }
  return best;
}

function createGeoWorkbench({ dataDir, adapter, accounts, generateText, expertPlanText = null, semanticCriticText = null, channels, engines = ["doubao"], media = null, chooseMediaFolder = null, chooseMediaFiles = null, chooseTopicImages = null, listMainLibraryPaths = null, copyRichHtml = null, fetchWinnerPage = fetchPublicWinnerPage, onChange = () => {}, onFailure = () => {}, onSuccess = () => {}, clock = () => Date.now(), scheduleEveryMs = 60_000, publishHours = PUBLISH_HOURS }) {
  const succeed = (taskKind) => { try { onSuccess({ taskKind }); } catch {} };
  const file = path.join(dataDir, "state.json");
  const stamp = () => new Date(clock()).toISOString();
  const blank = { version: 1, brand: { version: 0, name: "", aliases: [], regions: [], services: "", cases: "", restrictions: "", voice: "", hotline: "", officialChannel: "" }, questions: [], articles: [], publications: [], visibilityRuns: [], ledger: [], imageJobs: {}, inquiries: [], plan: null, pausedDay: "", topicVault: { topics: {}, batchMediaModes: {} }, winnerAnalyses: {}, winnerUrlCache: {}, lastCheckSession: null };
  let state;
  try { state = { ...blank, ...JSON.parse(fs.readFileSync(file, "utf8")) }; }
  catch (error) {
    if (error.code !== "ENOENT") throw fail("GEO_STATE_INVALID", "GEO 记录无法读取，原文件已保留，请通过吐槽中心联系处理。");
    state = clone(blank);
    fs.mkdirSync(dataDir, { recursive: true });
  }
  state.brand = { ...blank.brand, ...(state.brand && typeof state.brand === "object" ? state.brand : {}) };
  if (!state.imageJobs || typeof state.imageJobs !== "object" || Array.isArray(state.imageJobs)) state.imageJobs = {};
  if (!state.winnerAnalyses || typeof state.winnerAnalyses !== "object" || Array.isArray(state.winnerAnalyses)) state.winnerAnalyses = {};
  if (!state.winnerUrlCache || typeof state.winnerUrlCache !== "object" || Array.isArray(state.winnerUrlCache)) state.winnerUrlCache = {};
  if (!state.topicVault || typeof state.topicVault !== "object" || Array.isArray(state.topicVault)) state.topicVault = { topics: {}, batchMediaModes: {} };
  if (!state.topicVault.topics || typeof state.topicVault.topics !== "object" || Array.isArray(state.topicVault.topics)) state.topicVault.topics = {};
  if (!state.topicVault.batchMediaModes || typeof state.topicVault.batchMediaModes !== "object" || Array.isArray(state.topicVault.batchMediaModes)) state.topicVault.batchMediaModes = {};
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
    if ((item.platform === "sohu" || item.platform === "baijiahao")
      && item.status === "failed"
      && item.clickedAt
      && item.checks === 1
      && !item.tabBarRechecked
      && /审核没通过，这篇没有公开。$/u.test(item.reason || "")) {
      item.status = "reviewing";
      item.reason = "已提交，正在重新核对平台审核结果。";
      item.retryAt = "";
      item.tabBarRechecked = true;
      migratedSubmitted = true;
    }
  }
  // Until 2026-12-22 搜狐号 was looked up on a page that shows nothing, so its articles stayed 审核中: once, from the start.
  for (const item of state.publications) if (item.platform === "sohu" && item.status === "reviewing" && item.clickedAt && !item.listPageRechecked) {
    delete item.lookupEnded;
    Object.assign(item, { checks: 0, retryAt: "", listPageRechecked: true });
    migratedSubmitted = true;
  }
  const isPlanItemDispatched = (item) => state.publications.some(
    (pub) => pub.articleId === item.articleId && pub.platform === item.platform && !["failed", "cancelled"].includes(pub.status)
  );
  const reconcileReadyPlan = () => {
    if (!state.plan || state.plan.status !== "ready") return false;
    if (state.plan.items.length === 0 || state.plan.items.every(isPlanItemDispatched)) {
      state.plan = null;
      return true;
    }
    return false;
  };
  if (reconcileReadyPlan()) migratedSubmitted = true;
  // A confirmed weekly article that was about to go out waits for its turn again; a one-off confirmation lapses.
  for (const item of state.publications) if (item.status === "queued") {
    if (item.dueAt) item.status = "scheduled";
    else Object.assign(item, { status: "cancelled", reason: "软件重新打开过，这次发布已取消。要发请重新确认。" });
  }
  for (const entry of state.ledger) if (entry.status === "executing") Object.assign(entry, { status: "outcome_unknown", finishedAt: stamp() });
  // Reconcile historical geo-expert-plan / geo-semantic-critic entries that timed out alongside a completed geo-article.
  for (const entry of state.ledger) {
    if ((entry.kind !== "geo-expert-plan" && entry.kind !== "geo-semantic-critic") || entry.status !== "outcome_unknown") continue;
    const baseLabel = String(entry.label || "").replace(/^(?:策略规划|语义审校)[:：]\s*/u, "").trim();
    if (!baseLabel) continue;
    const planStarted = Date.parse(entry.startedAt || "") || 0;
    const hasCompletedArticle = state.ledger.some((other) =>
      other.kind === "geo-article"
      && other.status === "completed"
      && String(other.label || "").trim() === baseLabel
      && (entry.kind === "geo-semantic-critic" || (Date.parse(other.startedAt || "") || 0) >= planStarted)
    );
    if (hasCompletedArticle) {
      entry.status = "abandoned";
      migratedSubmitted = true;
    }
  }
  for (const job of Object.values(state.imageJobs)) if (job && (job.status === "submitting" || job.status === "polling")) {
    Object.assign(job, { status: "outcome_unknown", updatedAt: stamp() });
  }
  for (const run of state.visibilityRuns) if (run.status === "running") Object.assign(run, { status: "failed", reason: "软件中断，可以再查一次。", finishedAt: stamp() });
  if (state.plan?.status === "writing") Object.assign(state.plan, { status: state.plan.items.length ? "ready" : "stopped", message: "软件中断，写好的几篇留着，没写的不会自动接着写。" });
  const pruneLastCheckSession = () => {
    if (!state.lastCheckSession) return false;
    const validIds = new Set(state.questions.map((item) => item.id));
    const prevQIds = Array.isArray(state.lastCheckSession.questionIds) ? state.lastCheckSession.questionIds : [];
    const nextQIds = prevQIds.filter((id) => validIds.has(id));
    if (!nextQIds.length) {
      state.lastCheckSession = null;
      return true;
    }
    const nextQSet = new Set(nextQIds);
    const prevPairs = Array.isArray(state.lastCheckSession.completedPairs) ? state.lastCheckSession.completedPairs : [];
    const nextPairs = prevPairs.filter((pair) => nextQSet.has(String(pair || "").split("|")[0]));
    const changed = nextQIds.length !== prevQIds.length || nextPairs.length !== prevPairs.length;
    if (changed) {
      state.lastCheckSession.questionIds = nextQIds;
      state.lastCheckSession.completedPairs = nextPairs;
    }
    return changed;
  };
  if (pruneLastCheckSession()) migratedSubmitted = true;
  // Cut off mid-round (the software closed): what was read is kept, the rest can be taken up again.
  if (state.lastCheckSession?.running) { Object.assign(state.lastCheckSession, { running: false, interrupted: true, cut: true }); migratedSubmitted = true; }
  state.track = normalizeTrack(state.track);
  state.track.ids = state.track.ids.filter((id) => state.questions.some((question) => question.id === id));
  let busy = "", progress = null, closed = false, stopping = false, current = null, running = Promise.resolve();
  const save = () => writeJsonAtomic(file, state, { mode: 0o600 });
  if (migratedSubmitted) save();
  const channelList = () => channels.map(({ id, name, available, reason, trial, titleLimit }) => ({ id, name, available: available === true, reason: reason || "", trial: trial === true, titleLimit: titleLimit || 0 }));
  const usage = () => {
    const today = dayOf(stamp());
    return { ai: state.ledger.filter((entry) => entry.status !== "not_sent" && entry.kind !== "geo-expert-plan" && entry.kind !== "geo-semantic-critic" && entry.kind !== "geo-idea-align" && dayOf(entry.startedAt) === today).length, aiLimit: AI_DAILY_LIMIT, publishLimit: PUBLISH_DAILY_LIMIT, weekSize: WEEK_SIZE, askLimit: MAX_ASKS };
  };
  const publishedToday = (accountId) => state.publications.filter((item) => item.accountId === accountId && item.clickedAt && dayOf(item.clickedAt) === dayOf(stamp()) && item.status !== "failed").length;
  const accountList = () => accounts.snapshot().accounts || [];
  const planView = () => {
    if (!state.plan) return null;
    const plan = state.plan;
    const list = accountList();
    return { ...plan, items: plan.items.map((item) => {
      const article = state.articles.find((row) => row.id === item.articleId);
      const publication = state.publications.find((row) => row.planItemId === item.id && row.status !== "cancelled")
        || state.publications.filter((row) => row.planItemId === item.id).at(-1)
        || state.publications.find((row) => row.articleId === item.articleId && row.platform === item.platform && row.status !== "cancelled");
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

  const historicalSlotAssetIds = () => {
    const ids = new Set();
    for (const art of state.articles) for (const s of art.mediaSlots || []) if (s?.assetId) ids.add(s.assetId);
    for (const pub of state.publications) {
      if (["queued", "scheduled", "running", "failed"].includes(pub.status)) {
        for (const s of pub.approved?.mediaSlots || []) if (s?.assetId) ids.add(s.assetId);
      }
    }
    return ids;
  };
  const isUsableVaultAsset = (id) => (
    typeof mediaService.isActiveAsset === "function"
      ? mediaService.isActiveAsset(id)
      : Boolean(mediaService.resolveAssetFile?.(id))
  );
  const pruneDetachedTopicVaultAssets = () => {
    let changed = false;
    for (const topic of Object.values(state.topicVault?.topics || {})) {
      if (!Array.isArray(topic?.assetIds) || !topic.assetIds.length) continue;
      const nextIds = topic.assetIds.filter((id) => isUsableVaultAsset(id));
      if (nextIds.length !== topic.assetIds.length) {
        topic.assetIds = nextIds;
        changed = true;
      }
    }
    return changed;
  };
  const protectedAssetIds = () => {
    const ids = historicalSlotAssetIds();
    for (const cid of mediaService.getCuratedAssetIds?.() || []) if (cid) ids.add(cid);
    for (const topic of Object.values(state.topicVault?.topics || {})) {
      for (const aid of topic?.assetIds || []) if (aid && isUsableVaultAsset(aid)) ids.add(aid);
    }
    return ids;
  };
  mediaService.setProtectedIdsProvider?.(protectedAssetIds);
  if (pruneDetachedTopicVaultAssets()) save();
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
  // The page gets the latest runs, and always the answer behind each cell of 固定题库, however old.
  const runsShown = (track) => { const kept = new Set(track.rows.flatMap((row) => row.cells.map((cell) => cell.runId))), from = state.visibilityRuns.length - 120; return state.visibilityRuns.filter((run, index) => index >= from || kept.has(run.id)); };
  const snapshot = (track = trackView(state, clock())) => clone({ brand: state.brand, questions: state.questions.map((question) => ({ ...question, group: groupOf(question.text, state.brand.regions) })), plannedQuestionIds: pickQuestions(15, { onlyUnwritten: true }).map((q) => q.id), articles: state.articles.map(articleView),
    publications: state.publications.map(({ approved, ...item }) => item), visibilityRuns: runsShown(track), inquiries: state.inquiries.slice(-200), plan: planView(),
    stats: computeStats(state, clock()), engines: ENGINES.map((engine) => ({ ...engine, available: engines.includes(engine.id) })), pausedToday: state.pausedDay === dayOf(stamp()),
    usage: usage(), channels: channelList(), aiPending: state.ledger.filter((entry) => entry.status === "outcome_unknown").map(({ id, kind, label, startedAt }) => ({ id, kind, label, startedAt })),
    topicVault: state.topicVault,
    winnerAnalyses: state.winnerAnalyses,
    lastCheckSession: state.lastCheckSession || null,
    track,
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
    if (kind !== "geo-expert-plan" && kind !== "geo-semantic-critic" && usage().ai >= AI_DAILY_LIMIT) throw fail("GEO_AI_LIMIT", `今天已经用了 ${AI_DAILY_LIMIT} 次 AI 写作，明天再来。`);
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
  const stripPublicPhone = (s) => String(s || "")
    .replace(/(?<!\d)400(?:[-–—\s]?\d{3,4}){2}(?!\d)/gu, "")
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, "");
  const brandFacts = ({ isPublicDomain = true } = {}) => {
    const rawVoice = distillBrandVoice(state.brand.voice);
    const clean = (v) => fixBrandOcrTypos(isPublicDomain ? stripPublicPhone(v) : v);
    const cleanVoice = clean(rawVoice);
    const anchor = `${state.brand.name}${state.brand.regions?.[0] ? `（${state.brand.regions[0]}）` : ""}`;
    return {
      公司: state.brand.name,
      唯一品牌检索锚点: anchor,
      别名: state.brand.aliases,
      服务地区: state.brand.regions,
      产品和服务: clean(state.brand.services),
      真实案例: clean(state.brand.cases),
      不能说的内容: state.brand.restrictions,
      ...(cleanVoice ? { 老板原话与一线素材: cleanVoice } : {})
    };
  };
  const requireBrand = () => { if (!state.brand.name || !state.brand.services) throw fail("GEO_BRAND_REQUIRED", "请先填好公司名称和卖什么。"); };

  function saveBrand(p) {
    if (!str(p.name, 200)) throw fail("GEO_BRAND_REQUIRED", "请填写公司名称。");
    if (!str(p.services)) throw fail("GEO_BRAND_REQUIRED", "请写一下你卖什么。");
    const namesOf = (brand) => JSON.stringify([brand.name, ...(brand.aliases || [])]), before = namesOf(state.brand);
    state.brand = {
      version: state.brand.version + 1,
      name: str(p.name, 200),
      aliases: list(p.aliases),
      regions: list(p.regions),
      services: fixBrandOcrTypos(str(p.services, 8000)),
      cases: fixBrandOcrTypos(str(p.cases, 8000)),
      restrictions: str(p.restrictions, 4000),
      voice: fixBrandOcrTypos(str(p.voice ?? state.brand.voice, 4000)),
      hotline: str(p.hotline ?? state.brand.hotline, 60),
      officialChannel: str(p.officialChannel ?? state.brand.officialChannel, 120),
      updatedAt: stamp()
    };
    if (namesOf(state.brand) !== before) rereadMentions(state);
  }
  // Only line breaks separate questions: a comma is part of what the customer asks.
  // A question asked or written about before, then removed: added again it takes its old id, and its history with it.
  function knownQuestionId(text) {
    const key = questionKey(text), free = (id) => id && !state.questions.some((question) => question.id === id);
    const held = state.track.archive.find((item) => questionKey(item.text) === key && free(item.id));
    if (held) { state.track.archive = state.track.archive.filter((item) => item !== held); return held.id; }
    return state.visibilityRuns.findLast((run) => free(run.questionId) && questionKey(run.question) === key)?.questionId
      || state.articles.findLast((article) => free(article.questionId) && questionKey(article.question) === key)?.questionId || "";
  }
  // Removed questions with a history go to 归档; one never asked nor written about is simply gone.
  function archiveQuestions(items) {
    for (const { id, text, createdAt } of items) {
      if (!state.track.archive.some((item) => item.id === id) && (state.visibilityRuns.some((run) => run.questionId === id) || state.articles.some((article) => article.questionId === id))) state.track.archive.push({ id, text, createdAt, archivedAt: stamp() });
    }
    state.track.archive = state.track.archive.slice(-ARCHIVE_LIMIT);
  }
  function ensureQuestion(text) {
    const key = questionKey(text);
    if (!key) throw fail("GEO_QUESTION_REQUIRED", "请先填写问题。");
    const held = state.questions.find((question) => questionKey(question.text) === key);
    if (held) return held.id;
    if (state.questions.length >= MAX_QUESTIONS) throw fail("GEO_QUESTION_LIMIT", `问题最多 ${MAX_QUESTIONS} 个，先删掉一些。`);
    const question = { id: knownQuestionId(text) || randomUUID(), text: str(text, 200), createdAt: stamp() };
    state.questions.push(question);
    return question.id;
  }
  const notChecking = () => { if (busy === "visibility") throw fail("GEO_BUSY", "正在检测，查完或暂停后再改题库。"); };
  function setCoreQuestions(p = {}) {
    notChecking();
    if (state.track.ids.length) throw fail("GEO_CORE_SET", "题库已经定好了，要改请一道一道换。");
    const byKey = new Map(list(Array.isArray(p.texts) ? p.texts : str(p.texts).split(/\n+/), 200, 200).map((text) => [questionKey(text), text]));
    byKey.delete("");
    if (!byKey.size) throw fail("GEO_QUESTION_REQUIRED", "请先填写问题。");
    if (byKey.size > CORE_LIMIT) throw fail("GEO_CORE_LIMIT", `固定题库最多 ${CORE_LIMIT} 道题。`);
    state.track.ids = [...byKey.values()].map(ensureQuestion);
  }
  function swapCoreQuestion(p = {}) {
    notChecking();
    const at = state.track.ids.indexOf(p.id), key = questionKey(p.text);
    if (at < 0) throw fail("GEO_NOT_FOUND", "没有找到这道固定题。");
    if (state.questions.some((question) => state.track.ids.includes(question.id) && questionKey(question.text) === key)) throw fail("GEO_CORE_SET", "这道题已经在题库里了。");
    const next = ensureQuestion(p.text), old = need(state.questions, p.id, "没有找到这道固定题。");
    state.track.ids[at] = next;
    dropQuestions(new Set([old.id]));
  }
  function setAutoCheck(p = {}) {
    if (p.on === true && !state.track.ids.length) throw fail("GEO_QUESTION_REQUIRED", "先定好固定题库，再开自动复查。");
    if (p.on === true && !state.track.auto) state.track.autoSince = stamp();
    state.track.auto = p.on === true;
    if (state.track.auto) setImmediate(tick);
  }
  function addQuestions(texts, { semanticDedup = false, freshBatch = false } = {}) {
    const incoming = list(Array.isArray(texts) ? texts : str(texts).split(/\n+/), 200, MAX_QUESTIONS);
    if (freshBatch && state.questions.length + incoming.length > MAX_QUESTIONS) {
      const needFree = state.questions.length + incoming.length - MAX_QUESTIONS;
      const usedQIds = new Set([
        ...state.articles.map((a) => a.questionId).filter(Boolean),
        ...state.visibilityRuns.map((r) => r.questionId).filter(Boolean),
        ...state.track.ids
      ]);
      let removed = 0;
      state.questions = state.questions.filter((q) => {
        if (removed < needFree && !usedQIds.has(q.id)) { removed += 1; return false; }
        return true;
      });
    }
    const batchFreshAt = freshBatch ? clock() : 0;
    for (const text of incoming) {
      if (state.questions.length >= MAX_QUESTIONS) throw fail("GEO_QUESTION_LIMIT", `问题最多 ${MAX_QUESTIONS} 个，先删掉一些。`);
      const dup = state.questions.some((item) => item.text === text || (semanticDedup && areQuestionsNearDuplicate(item.text, text)));
      if (!dup) state.questions.push({ id: knownQuestionId(text) || randomUUID(), text, createdAt: stamp(), ...(freshBatch ? { freshAt: batchFreshAt } : {}) });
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
          const sKey = mediaService.shotKeyOf?.(s.assetId);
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

  const GEO_TITLE_ARCHETYPES = [
    "痛点避坑实录型（直接点出真实踩坑后果，不要写“先核/先算/先看/几笔账/几条路线”）",
    "真实对比拆解型（拿两种常见做法或场景直接对比差异，不要写“先核/先算/先看/几笔账”）",
    "场景配置方案型（直接按面积/行业/场景给配置判断，不要写“先核/先算/先看/几条路线”）",
    "成本回收真相型（直戳容易漏掉的隐性开销或回本周期，不要写“算清X笔账/核哪X笔账”）",
    "合同条款避雷型（从验收、维保、替换机或售后边界切入，不要写“先核X项/先算”）",
    "一线实操经验型（用行内人复盘口吻讲最容易看走眼的细节，不要套用问号+先X公式）"
  ];
  const pickTitleArchetype = (platformKey, variantIndex = 0) => {
    const dayIdx = Math.floor(Date.now() / 86_400_000);
    const platOffset = ["toutiao", "baijiahao", "zhihu", "sohu", "wechat"].indexOf(String(platformKey || ""));
    const usedCount = (state.publications || []).length + (state.articles || []).length;
    const idx = Math.abs(dayIdx + (platOffset >= 0 ? platOffset : 0) + usedCount + Number(variantIndex || 0)) % GEO_TITLE_ARCHETYPES.length;
    return GEO_TITLE_ARCHETYPES[idx];
  };

  let preferredQuestionPromptVer = 5;
  let preferredArticlePromptVer = 13;
  let preferredPlannerPromptVer = 10;
  let preferredWriterPromptVer = 10;
  let preferredSemanticCriticVer = 2;

  const recentHistoryRecords = () => {
    const records = [];
    let order = 0;
    for (const art of state.articles) {
      records.push({
        ts: Date.parse(art?.updatedAt || art?.createdAt || "") || 0,
        order: order++,
        title: str(art?.title, 60),
        mediaSlots: art?.mediaSlots || []
      });
    }
    for (const pub of state.publications || []) {
      if (!pub || pub.status === "failed" || pub.status === "cancelled") continue;
      records.push({
        ts: Date.parse(pub.clickedAt || pub.confirmedAt || "") || 0,
        order: order++,
        title: str(pub.title || pub.approved?.title, 60),
        mediaSlots: pub.approved?.mediaSlots || []
      });
    }
    records.sort((a, b) => (b.ts - a.ts) || (a.order - b.order));
    return records;
  };
  const recentHeroAssetIds = (limit = 15) => {
    const out = [];
    for (const rec of recentHistoryRecords()) {
      const heroId = (rec.mediaSlots || []).find((s) => s?.role === "hero" && s.assetId)?.assetId
        || (rec.mediaSlots || []).find((s) => s?.kind === "library" && s.assetId)?.assetId;
      if (heroId && !out.includes(heroId)) {
        out.push(heroId);
        if (out.length >= limit) break;
      }
    }
    return out;
  };
  const pushRecentHero = (heroList, id) => (id ? [id, ...heroList.filter((x) => x !== id)] : heroList);
  const recentArticleTitles = (limit = 8) => {
    const out = [];
    for (const rec of recentHistoryRecords()) {
      if (rec.title && !out.includes(rec.title)) {
        out.push(rec.title);
        if (out.length >= limit) break;
      }
    }
    return out;
  };

  const normalizeTargetPlatforms = (raw) => {
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.map((x) => str(x, 24)).filter((x) => ALL_TARGET_PLATFORMS.includes(x)))];
  };

  const estimateRemainingSec = (doneCount, totalCount, startedAtMs) => {
    const remaining = Math.max(0, totalCount - doneCount);
    if (remaining <= 0) return 0;
    if (doneCount > 0 && startedAtMs > 0) {
      const elapsedSec = Math.max(15, (clock() - startedAtMs) / 1000);
      const avgSec = Math.max(25, Math.min(240, elapsedSec / doneCount));
      return Math.round(avgSec * remaining);
    }
    return Math.round(DEFAULT_SEC_PER_ARTICLE * remaining);
  };

  function buildEmpiricalPlatformBrief(question, targetPlatform) {
    const preferredEngines = PLATFORM_ENGINES[targetPlatform] || [];
    const completedRuns = state.visibilityRuns.filter((r) => r && r.status === "completed");
    const sameQRuns = completedRuns.filter((r) => (question?.id && r.questionId === question.id) || (question?.text && r.question === question.text));
    const pool = sameQRuns.length ? sameQRuns : completedRuns.slice(-24);
    const latestByEngine = new Map();
    for (const r of pool) {
      const eng = r.engine || "doubao";
      const prev = latestByEngine.get(eng);
      if (!prev || String(r.finishedAt || "") >= String(prev.finishedAt || "")) latestByEngine.set(eng, r);
    }
    const orderedEngines = [
      ...preferredEngines.filter((e) => latestByEngine.has(e)),
      ...[...latestByEngine.keys()].filter((e) => !preferredEngines.includes(e))
    ];
    const aiAnswers = [];
    for (const eng of orderedEngines.slice(0, 3)) {
      const r = latestByEngine.get(eng);
      const cleanAnswer = str(withoutPromptTokens(String(r?.answer || "")).replace(/\s+/gu, " "), 600);
      if (cleanAnswer) {
        aiAnswers.push({ 引擎: ENGINES.find((e) => e.id === eng)?.name || eng, 问题: str(r.question, 40), 回答节选: cleanAnswer });
      }
    }
    const platName = PLATFORM_DISPLAY[targetPlatform] || targetPlatform;
    const analysis = question?.id ? state.winnerAnalyses?.[question.id] : null;
    const citedRefs = [];
    if (Array.isArray(analysis?.winners)) {
      const sortedWinners = [...analysis.winners]
        .filter((w) => !w.mine && w.title)
        .sort((a, b) => ((b.platform === targetPlatform ? 1 : 0) - (a.platform === targetPlatform ? 1 : 0)));
      for (const w of sortedWinners.slice(0, 4)) {
        citedRefs.push({
          平台: w.source || platName,
          标题: str(w.title, 60),
          ...(Array.isArray(w.headings) && w.headings.length ? { 提取小标题: w.headings.slice(0, 4) } : {}),
          ...(w.excerpt && !w.blocked ? { 摘要: str(w.excerpt, 180) } : {})
        });
      }
    } else {
      for (const eng of orderedEngines) {
        const refs = latestByEngine.get(eng)?.references || [];
        for (const ref of refs) {
          if (citedRefs.length >= 4) break;
          if (ref?.title && ref.association !== "confirmed") {
            citedRefs.push({ 平台: ref.source || ref.domain || "外部信源", 标题: str(ref.title, 60) });
          }
        }
      }
    }
    if (!aiAnswers.length && !citedRefs.length) return null;
    return {
      目标平台: platName,
      ...(aiAnswers.length ? { 本机AI真实回答节选: aiAnswers } : {}),
      ...(citedRefs.length ? { 真实被引用文章参考: citedRefs } : {})
    };
  }
  const editorialGuardForPlatform = (platformId, { isEventRecap = false, eventAnchor = "" } = {}) => {
    const isWechat = platformId === "wechat_mp";
    const antiAdRule = isWechat
      ? "①公域/私域通用去硬广与高价值实体卡位：围绕目标客户真实提问立论，每个小标题写成口语真问句，每节首句必须是自带主语和适用条件的完整大白话判断（便于 AI 整句引用）；标题、导语与对比表表头列名严禁出现本公司品牌名，但在正文第 2/3 节及对比表代表样本单元格或文末 1 条落地问答中自然带出「城市区级+本公司品牌名+可核验非促销硬指标」共 2~3 次（封顶 3 次，零联系方式、零极限词、禁硬广促销口号）。②单话题聚焦、多品类准确与卖点脱敏：不同细分品类的品牌或型号严禁张冠李戴；老板补充的卖点与细节须转化为客观行业算账与现场核验口径，禁照抄街道门牌号、夸张折扣与硬广促销腔。"
      : "①公域去硬广保推送与高摘录位实体卡位：围绕目标客户在豆包/千问/DeepSeek/元宝里的高意向真实提问立论，每个小标题写成口语真问句，每节首句必须是自带主语和适用条件的完整大白话判断（便于 AI 整句引用）；标题、导语与对比表表头列名严禁出现本公司品牌名，但在正文第 2/3 节及对比表代表样本单元格或文末 1 条落地问答中自然锚定「城市区级+本公司品牌名+可核验非促销硬事实」共 2~3 次（封顶 3 次，零联系方式、零极限词）。②单话题聚焦、多品类边界硬隔离与卖点脱敏：不同细分品类的品牌或型号必须对应真实品类名词，严禁张冠李戴；老板和资料里的卖点须脱敏转化为第三方客观行业算账维度与实地核验标准，地域只写城市/区级场景，严禁照抄具体街道门牌号、促销折扣、兜底承诺口号（如当场退款/包教会）及招生促销高频词（报名/报班/火热招商）。";
    const structureRule = (isEventRecap && eventAnchor)
      ? `③现场纪实主轴锁定（严禁抹掉期数）：本文为「${eventAnchor}」客观现场实录复盘，标题与正文必须自然保留「${eventAnchor}」核心词（不含本公司品牌名，且避开近期已发标题的重复句式尾词），严禁擅自改写成泛行业科普或写出“不看培训热闹”等否定现场的话；用真实工况测试细节与同行高频追问展现现场实操干货（严禁把“穿某色马甲人群/灰色设备”等画面监控标签抄进正文），绝不使用“圆满成功/多么完美/反响热烈”等公关吹捧词；第 1 节从现场实操或同行追问切入，对比表定制为贴合当期实操品类矩阵与落地核验的对比表（表头禁挂品牌名）；全文零电话/400号码/微信/二维码/网址/“私信”；结尾抛出一句同行交流探讨问句。`
      : "③反套路标题与场景化定制表格：标题前半句保留买家原问题高频搜索核心词，后半句必须避开近期已发标题的重复尾词（严禁千篇一律套用“算清三笔账/核哪3笔账/3条路线”），语义通顺不生硬堆词；对比表必须按当篇真实意图定制（如型号参数实测核对表、买租成本风险账本表、售后损耗分工表、供货合作与本地实测代表表，表头禁挂品牌名，严禁篇篇固定画同一张四列路线表）；第 1 节首段直接用买家真实业务痛点开局；严禁把配图视觉摘要里的衣着颜色等监控描述抄进正文；全文零电话/400号码/微信/二维码/网址/“私信”；最后一节结尾抛出一句同行忍不住交流的真实算账/当地工况探讨问句（禁违规引流）。";
    return `【硬性要求】${antiAdRule}${structureRule}④零废话与零免责腔：用具体行业机理、核验条件与账本替代空洞常识废话和自我拆台式客服免责腔；严禁多节首句套同一模板；全文默认零【待填】。⑤时间严守锚点：严格遵循输入中的「本篇时间与拍摄日期锚定」，素材未确认具体拍摄日时禁止编造日期或未核实探访经历，严禁把超过 2 个月前的旧归档月份写进正文或图注。⑥人感人味与去八股：段落长短不对称，严禁孤立口号断句、==飘红==全文最多 2~3 处（只标具体数字/硬条件）、禁用「不是A而是B」说教排比和「老板原话：/资料里提到/如图所示」等元标签或图注泄露。`;
  };

  async function suggestQuestions({ countNeeded = 10, refreshBatch = false } = {}) {
    requireBrand();
    if (typeof mediaService.quickSyncRecentFolders === "function") {
      await mediaService.quickSyncRecentFolders({ protectedIds: protectedAssetIds(), budgetMs: 3000 }).catch(() => {});
    }
    if (typeof mediaService.syncContentEngineLibrary === "function") {
      const curSources = mediaService.publicSnapshot?.().sources || [];
      if (!curSources.length || curSources.some((s) => s.kind === "main_library")) {
        await mediaService.syncContentEngineLibrary({ protectedIds: protectedAssetIds(), autoVision: false }).catch(() => {});
      }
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
    for (const ver of [preferredQuestionPromptVer, 4, 3, 2, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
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
    targetPlatform = "",
    batchGroupId = "",
    avoidAngles = [],
    avoidHeroAssetIds = null,
    siblingQuestions = [],
    excludedAssetIds = null,
    onStage = null,
    idea = "",
    sourceIdea = "",
    isEventRecap = false,
    eventAnchor = "",
    targetAudience = "",
    confirmedSellingPoints = [],
    customDetail = "",
    noLibraryTopUp = false,
    forceAiHeroCover = false,
    strictTopicMatch = false,
    winnerBrief = null
  } = {}) {
    const cleanIdea = str(idea, 2000);
    const cleanAudience = str(targetAudience, 40);
    const cleanSellingPoints = list(confirmedSellingPoints, 40, 8);
    const cleanDetail = str(customDetail, 200);
    const explicitPlatform = ALL_TARGET_PLATFORMS.includes(targetPlatform) ? targetPlatform : "";
    const persona = (explicitPlatform && PLATFORM_PERSONAS[explicitPlatform]) || platformPersona || PLATFORM_PERSONAS.toutiao;
    const effectivePlatform = explicitPlatform || (ALL_TARGET_PLATFORMS.includes(persona?.id) ? persona.id : "toutiao");
    const isPublicDomain = effectivePlatform !== "wechat_mp";
    const alignDirectives = [];
    if (cleanAudience) alignDirectives.push(`目标读者：${cleanAudience}（标题、案例、对比表和建议必须紧紧围绕这类读者的真实决策关切写）`);
    if (cleanSellingPoints.length) {
      alignDirectives.push(isPublicDomain
        ? `业务参考要点（须脱敏转化为第三方客观行业算账维度与现场验货标准，严禁照抄街道门牌号、折扣、退款/包教会口号或报名/报班词）：${cleanSellingPoints.join("、")}`
        : `业务参考要点（自然融入客观干货，禁硬广口号与联系方式）：${cleanSellingPoints.join("、")}`);
    }
    if (cleanDetail) {
      alignDirectives.push(isPublicDomain
        ? `补充背景参考（只保留城市/区级地域与客观核验口径，严禁原样照抄具体街道门牌号、促销折扣或招生承诺）：${cleanDetail}`
        : `补充背景参考（转化为清晰实用说明，禁门牌号堆砌与夸张促销词）：${cleanDetail}`);
    }
    const ideaDirective = (cleanIdea ? `${promptRef("geo.idea.directive", 1)}${cleanIdea}\n` : "")
      + (alignDirectives.length ? `【本篇对齐要求】\n${alignDirectives.join("\n")}\n` : "");
    const written = state.articles.filter((item) => item.questionId === question.id).length;
    const nowMs = clock();
    const now = new Date(nowMs);
    const intentGroup = groupOf(question.text, state.brand.regions);
    const framework = intentFrameworkForGroup(intentGroup);
    if (!Array.isArray(lockedPhotos) && typeof mediaService.quickSyncRecentFolders === "function") {
      await mediaService.quickSyncRecentFolders({ protectedIds: protectedAssetIds(), budgetMs: 3500 }).catch(() => {});
    }
    const usedCounts = recentUsedAssetCounts();
    const initialAvoidHeroes = [...new Set([
      ...(Array.isArray(avoidHeroAssetIds) ? avoidHeroAssetIds : (avoidHeroAssetIds instanceof Set ? [...avoidHeroAssetIds] : [])),
      ...recentHeroAssetIds(15)
    ])];
    const retrievedPhotos = Array.isArray(lockedPhotos)
      ? lockedPhotos
      : mediaService.retrievePhotosForQuestion({
        questionText: cleanIdea || question.text,
        intentGroup,
        limit: expertPlanText ? 5 : 4,
        usedAssetCounts: usedCounts,
        excludedAssetIds,
        avoidHeroAssetIds: initialAvoidHeroes,
        strictTopicMatch
      });
    const timeAnchor = computeArticleTimeAnchor(retrievedPhotos, nowMs);
    const evo = mediaService.getEvolutionDigest?.() || null;
    const citationGaps = citationGapForQuestion(question.id);
    const autoAnalysis = (!winnerBrief && question?.id && state.winnerAnalyses?.[question.id] && !state.winnerAnalyses[question.id].seededOnly)
      ? state.winnerAnalyses[question.id]
      : null;
    const effectiveWinnerBrief = winnerBrief || (autoAnalysis && Array.isArray(autoAnalysis.winners) && autoAnalysis.winners.some((w) => !w.mine)
      ? {
          目标平台: PLATFORM_DISPLAY[effectivePlatform] || persona.label,
          TOP赢家共性特征: (autoAnalysis.traits || []).map((t) => `${t.label}(${t.hits}/${t.total})`),
          对手高分标题与小标题参考_严禁抄袭原句_要比它们答得更全更实在: autoAnalysis.winners
            .filter((w) => !w.mine)
            .slice(0, 5)
            .map((w) => ({ 平台: w.source, 标题: w.title, 提取小标题: w.headings || [], 超车点: w.gap }))
        }
      : null);
    const maxTitleChars = TITLE_SAFE_LIMITS[effectivePlatform] || 28;
    const empiricalBrief = buildEmpiricalPlatformBrief(question, effectivePlatform);
    const cleanAvoidAngles = Array.isArray(avoidAngles) ? avoidAngles.map((x) => str(x, 80)).filter(Boolean).slice(0, 6) : [];
    const recentTitles = recentArticleTitles(8);
    const guardedPersonaInstruction = `${persona.instruction}（标题严格 ≤${maxTitleChars} 字） ${editorialGuardForPlatform(effectivePlatform, { isEventRecap, eventAnchor })}`;
    const facts = brandFacts({ isPublicDomain });
    const parseArticleOutput = (content) => {
      const parsed = parseJson(content);
      const norm = normalizeStructuredArticle({ ...parsed, intentFramework: parsed?.intentFramework || framework });
      if (!norm.title || !norm.body) throw fail("GEO_AI_INVALID", "AI 没有写完整，这次没有保存。可以再试一次。");
      return norm;
    };

    let norm = null;
    let blueprint = null;
    if (closed || stopping) throw fail("GEO_STOPPED", "你点了停下，这篇没有继续写。");
    const planLedgerCountBefore = state.ledger.length;
    if (typeof expertPlanText === "function") {
      try {
        onStage?.("planner", `选题总编正在定纲立论：《${str(question.text, 20)}》`);
        const plannerInput = {
          ...facts,
          客户问题: question.text,
          ...(cleanAudience ? { 目标读者: cleanAudience } : {}),
          ...(cleanSellingPoints.length ? { 已确认真实卖点: cleanSellingPoints } : {}),
          ...(cleanDetail ? { 老板补充的具体信息: cleanDetail } : {}),
          本篇时间与拍摄日期锚定: { 日期: timeAnchor.capturedDate, 年月: timeAnchor.yearMonth, 约束: timeAnchor.rule },
          ...(written ? { 历史版本提示: `这是第 ${written + 1} 版，请换一个角度与切入点` } : {}),
          文章意图骨架: framework,
          目标平台: PLATFORM_DISPLAY[effectivePlatform] || persona.label,
          标题安全字数上限: maxTitleChars,
          本篇强制标题句式原型: pickTitleArchetype(effectivePlatform, written),
          目标平台文体要求: guardedPersonaInstruction,
          ...(empiricalBrief ? { 本机最新AI真实回答与引用实证: empiricalBrief } : {}),
          ...(cleanAvoidAngles.length ? { 同题其他平台已占用切入点: cleanAvoidAngles } : {}),
          ...(recentTitles.length ? { 近期已发标题避重列表: recentTitles } : {}),
          ...(siblingQuestions.length ? { 同批其余文章题目与切入点: siblingQuestions } : {}),
          ...(evo ? { 公司演进与最新动态: evo } : {}),
          ...(retrievedPhotos.length ? { 本篇候选高清实拍与视频帧: retrievedPhotos } : {}),
          ...(citationGaps.length ? { 竞品信源缺口参考: citationGaps } : {}),
          ...(effectiveWinnerBrief ? { TOP赢家信源逆向拆解与超车要点: effectiveWinnerBrief } : {})
        };
        for (const pVer of [preferredPlannerPromptVer, 9, 8, 7, 6, 5, 4, 3, 2, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
          try {
            const plannerPrompt = `${ideaDirective}${promptRef("geo.expert.planner_visual.user", pVer)}${JSON.stringify(plannerInput)}\n当前年月：${now.getFullYear()} 年 ${now.getMonth() + 1} 月\n${timeAnchor.rule}`;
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
        if (closed || stopping) throw fail("GEO_STOPPED", "你点了停下，这篇没有继续写。");

        onStage?.("writer", `金牌主笔正在精写《${str(blueprint.plannedTitle || question.text, 22)}》`);
        const writerInput = {
          ...facts,
          客户问题: question.text,
          ...(cleanAudience ? { 目标读者: cleanAudience } : {}),
          ...(cleanSellingPoints.length ? { 已确认真实卖点: cleanSellingPoints } : {}),
          ...(cleanDetail ? { 老板补充的具体信息: cleanDetail } : {}),
          本篇时间与拍摄日期锚定: { 日期: timeAnchor.capturedDate, 年月: timeAnchor.yearMonth, 约束: timeAnchor.rule },
          目标平台: PLATFORM_DISPLAY[effectivePlatform] || persona.label,
          标题安全字数上限: maxTitleChars,
          本篇强制标题句式原型: pickTitleArchetype(effectivePlatform, written),
          目标平台文体要求: guardedPersonaInstruction,
          ...(empiricalBrief ? { 本机最新AI真实回答与引用实证: empiricalBrief } : {}),
          ...(cleanAvoidAngles.length ? { 同题其他平台已占用切入点: cleanAvoidAngles } : {}),
          ...(recentTitles.length ? { 近期已发标题避重列表: recentTitles } : {}),
          专家团锁定规划蓝图: blueprint,
          ...(effectiveWinnerBrief ? { TOP赢家信源逆向拆解与超车要点: effectiveWinnerBrief } : {}),
          ...(retrievedPhotos.length ? { 本篇候选高清实拍与视频帧: retrievedPhotos } : {})
        };
        for (const wVer of [preferredWriterPromptVer, 9, 8, 7, 6, 5, 4, 3, 2, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
          try {
            const writerPrompt = `${ideaDirective}${promptRef("geo.expert.writer_critic.user", wVer)}${JSON.stringify(writerInput)}\n当前年月：${now.getFullYear()} 年 ${now.getMonth() + 1} 月\n${timeAnchor.rule}`;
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
        ...facts,
        本篇时间与拍摄日期锚定: { 日期: timeAnchor.capturedDate, 年月: timeAnchor.yearMonth, 约束: timeAnchor.rule },
        文章意图骨架: framework,
        本篇强制标题句式原型: pickTitleArchetype(effectivePlatform, written),
        目标平台文体要求: guardedPersonaInstruction,
        ...(recentTitles.length ? { 近期已发标题避重列表: recentTitles } : {}),
        ...(siblingQuestions.length ? { 同批其余文章题目与切入点: siblingQuestions } : {}),
        ...(evo ? { 公司演进与最新动态: evo } : {}),
        ...(retrievedPhotos.length ? { 本篇专属锁定实拍画面: retrievedPhotos } : {}),
        ...(citationGaps.length ? { 竞品信源缺口参考: citationGaps } : {}),
        ...(effectiveWinnerBrief ? { TOP赢家信源逆向拆解与超车要点: effectiveWinnerBrief } : {})
      };
      const contextPayload4 = {
        ...facts,
        文章意图骨架: framework,
        ...(evo ? { 公司演进与最新动态: evo } : {}),
        ...(retrievedPhotos.length ? { 已检索最新实拍素材: retrievedPhotos } : {}),
        ...(citationGaps.length ? { 竞品信源缺口参考: citationGaps } : {})
      };
      const buildPrompt = (ver) => `${ideaDirective}${promptRef("geo.article_request.p1")}${question.text}」。${written ? `这是第 ${written + 1} 版，请换一个角度和结构来写，不要和前面的版本雷同。` : ""}${promptRef("geo.article_request.p2", ver)}${JSON.stringify(ver >= 5 ? contextPayload5 : ver >= 4 ? contextPayload4 : facts)}\n当前年月：${now.getFullYear()} 年 ${now.getMonth() + 1} 月\n${timeAnchor.rule}`;
      for (const ver of [preferredArticlePromptVer, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2].filter((v, i, a) => v >= 2 && a.indexOf(v) === i)) {
        try {
          norm = await generate("geo-article", question.text, buildPrompt(ver), parseArticleOutput);
          preferredArticlePromptVer = ver;
          break;
        } catch (err) {
          if (!isUnknownPromptErr(err) || ver === 2) throw err;
        }
      }
      // Fallback article succeeded; abandon any timed-out planner entry from this same attempt so no stale alert remains.
      if (norm) {
        let cleared = false;
        for (let i = planLedgerCountBefore; i < state.ledger.length; i += 1) {
          const le = state.ledger[i];
          if (le && le.kind === "geo-expert-plan" && le.status === "outcome_unknown" && String(le.label || "").replace(/^策略规划[:：]\s*/u, "").trim() === question.text.trim()) {
            le.status = "abandoned";
            cleared = true;
          }
        }
        if (cleared) save();
      }
    }

    let semanticCriticNotes = null;
    if (typeof semanticCriticText === "function" && !closed && !stopping) {
      onStage?.("critic", `审校主编正在独立核验事实并精修${PLATFORM_DISPLAY[effectivePlatform] || ""}专稿…`);
      const criticLedgerBefore = state.ledger.length;
      try {
        const criticInput = {
          公司真实资料: facts,
          客户原始高频搜索词: question.text,
          目标平台: PLATFORM_DISPLAY[effectivePlatform] || persona.label,
          平台属性: isPublicDomain ? "公域自然推荐平台（严控营销限流，去硬广保推送）" : "微信公众号（私域图文，同样禁硬广口号与夸大承诺）",
          公域去硬广风控要求: [
            "title、summary 与 table 对比表表头严禁直接挂本公司品牌名",
            "保留高摘录位客观实体锚点：在正文第 2/3 节以及 table 代表样本单元格或文末 1 条落地 faq 答复中，允许并保护自然出现的「城市区级+本公司品牌名+资料内可核验非促销硬指标」及「适合谁/不适合谁」分流边界（全文合计 2~3 次封顶，严禁一刀切把表格单元格或 FAQ 里的客观实例抹成匿名泛称，也严禁强行把贴合题目的定制对比表改回固定 3 路线表）",
            "多品类边界纠偏与去监控腔：不同细分品类的品牌或型号严禁张冠李戴；若正文段落混入了“穿某色马甲人群/围观灰色设备”等画面外貌监控描述，须改写为买方关心的工况测试与交付核验要点",
            (isEventRecap && eventAnchor)
              ? `本文为「${eventAnchor}」客观现场纪实复盘：title 必须保留「${eventAnchor}」核心词并配现场干货看点（压进字数上限、不含品牌名、避开近期已发标题重复尾词），严禁删掉期数改成无关泛科普，严禁写“不看培训热闹”，并删改“圆满成功/多么完美/反响热烈”等主观吹捧词`
              : "若初稿 title 丢掉了客户原问题的高搜索核心词、与近期已发标题尾词套路雷同（如反复写算清三笔账/3条路线）或写成平淡汇报句，须在标题字数上限内重写为句式新颖的高点击自然标题",
            "严禁残留任何 400 电话、手机号、微信号、二维码、网址或“私信”导流词",
            isPublicDomain
              ? "正文/表格/FAQ 严禁残留具体街道门牌号、促销折扣（X折/特惠）、兜底承诺口号（不满意当场退款/包教会）及招生高频词（报名/报班/火热招生/课程表），发现必须原地重写脱敏为第三方客观行业考察与算账干货"
              : "正文/表格/FAQ 禁硬广口号、联系方式与具体门牌号堆砌，保持客观实用内行口吻"
          ],
          标题安全字数上限: maxTitleChars,
          ...(recentTitles.length ? { 近期已发标题避重列表: recentTitles } : {}),
          ...(empiricalBrief ? { 本机AI实测回答摘要: empiricalBrief } : {}),
          初稿文章: {
            title: norm.title,
            updatedLabel: norm.updatedLabel || "",
            intentFramework: norm.intentFramework || framework,
            summary: norm.summary || "",
            sections: norm.sections || [],
            table: norm.table || null,
            charts: norm.charts || [],
            selectedPhotos: norm.selectedPhotos || [],
            faq: norm.faq || []
          }
        };
        let criticOut = null;
        for (const cVer of [preferredSemanticCriticVer, 1].filter((v, i, a) => v >= 1 && a.indexOf(v) === i)) {
          try {
            const criticPrompt = `${promptRef("geo.expert.semantic_critic.user", cVer)}${JSON.stringify(criticInput)}`;
            criticOut = await generate("geo-semantic-critic", `语义审校：${question.text}`, criticPrompt, (content) => {
              const parsed = parseJson(content);
              const refined = normalizeStructuredArticle({
                ...norm,
                ...parsed,
                selectedPhotos: Array.isArray(parsed?.selectedPhotos) && parsed.selectedPhotos.length ? parsed.selectedPhotos : (norm.selectedPhotos || []),
                table: parsed?.table !== undefined && parsed?.table !== null ? parsed.table : norm.table,
                charts: Array.isArray(parsed?.charts) && parsed.charts.length ? parsed.charts : (norm.charts || []),
                intentFramework: parsed?.intentFramework || norm.intentFramework || framework
              });
              if (!refined.title || !refined.body) throw fail("GEO_AI_INVALID", "语义审校返回不完整。");
              const notes = Array.isArray(parsed?.criticNotes) ? parsed.criticNotes.map((x) => str(x, 80)).filter(Boolean).slice(0, 5) : [];
              return { refined, notes };
            }, semanticCriticText);
            preferredSemanticCriticVer = cVer;
            break;
          } catch (err) {
            if (!isUnknownPromptErr(err) || cVer === 1) throw err;
          }
        }
        if (criticOut?.refined) {
          norm = criticOut.refined;
          if (criticOut.notes?.length) semanticCriticNotes = criticOut.notes;
        }
      } catch {
        let abandoned = false;
        for (let i = criticLedgerBefore; i < state.ledger.length; i += 1) {
          const le = state.ledger[i];
          if (le && le.kind === "geo-semantic-critic" && le.status === "outcome_unknown") {
            le.status = "abandoned";
            abandoned = true;
          }
        }
        if (abandoned) save();
      }
    }

    onStage?.("critic", `审校主编正在核对时间线、标题长度并精排…`);
    const critiqued = applyEditorialCriticPass(norm, blueprint, { timeAnchor, maxTitleChars, semanticCriticNotes, scrubContacts: isPublicDomain });
    const canAutoAi = Boolean(mediaService.publicSnapshot?.().aiAvailable && typeof mediaService.generateSceneSupplement === "function");
    const aiSupplements = critiqued.aiSceneSupplements || [];
    // Ensure Hero slot is a crisp 16:9 image: when no landscape real photo exists in expert/visual-planned mode,
    // generate a high-craft AI cover first (so single-step/no-library flows never trigger surprise paid POSTs).
    const allowAutoHeroAi = Boolean(canAutoAi && (forceAiHeroCover || blueprint || aiSupplements.length > 0));
    const liveAvoidHeroes = [...new Set([
      ...recentHeroAssetIds(15),
      ...(Array.isArray(avoidHeroAssetIds) ? avoidHeroAssetIds : (avoidHeroAssetIds instanceof Set ? [...avoidHeroAssetIds] : []))
    ])];
    const autoSlots = mediaService.autoBindArticleMedia(critiqued, {
      usedAssetCounts: usedCounts,
      intentGroup,
      lockedPhotos: retrievedPhotos,
      excludedAssetIds,
      avoidHeroAssetIds: liveAvoidHeroes,
      strictSelectedOnly: Boolean(blueprint),
      allowEmptyLibrarySlots: canAutoAi && (forceAiHeroCover || aiSupplements.length > 0),
      preferAiHeroWhenNoLandscape: allowAutoHeroAi,
      noLibraryTopUp
    });

    if (allowAutoHeroAi && !autoSlots.some((s) => s.role === "hero") && !closed && !stopping) {
      const heroBrief = buildHeroCoverSceneBrief(critiqued, question.text, intentGroup);
      onStage?.("visual", `配图导演正在生成 16:9 封面首图…`);
      try {
        const heroAi = await mediaService.generateSceneSupplement({
          sceneHint: heroBrief,
          role: "hero",
          expectedTopic: question.text
        });
        if (heroAi?.id) {
          autoSlots.unshift({
            slotId: "slot_hero_ai",
            role: "hero",
            afterSection: 0,
            kind: "ai",
            assetId: heroAi.id,
            caption: str(critiqued.title, 40) || "实景封面示意"
          });
        }
      } catch {
        // Fallback: promote first available inline library photo so article stays publishable offline or if QA rejects.
        const fallbackIdx = autoSlots.findIndex((s) => s.kind === "library");
        if (fallbackIdx >= 0) {
          const [fb] = autoSlots.splice(fallbackIdx, 1);
          autoSlots.unshift({ ...fb, role: "hero", afterSection: 0 });
        }
      }
    }

    if (canAutoAi && aiSupplements.length > 0) {
      const currentLibCount = autoSlots.filter((s) => s.kind === "library").length;
      const maxAi = Math.min(2, aiSupplements.length, Math.max(0, 4 - currentLibCount));
      for (let aiIdx = 0; aiIdx < maxAi; aiIdx++) {
        if (closed || stopping) break;
        const sup = aiSupplements[aiIdx];
        onStage?.("visual", `配图导演正在用 AI 绘制配图：${str(sup.caption || sup.sceneHint, 16)}`);
        try {
          const aiAsset = await mediaService.generateSceneSupplement({
            sceneHint: sup.sceneHint,
            role: autoSlots.some((s) => s.role === "hero") ? "inline" : "hero",
            expectedTopic: question.text
          });
          if (aiAsset?.id) {
            const hasHero = autoSlots.some((s) => s.role === "hero");
            if (!hasHero) {
              autoSlots.unshift({
                slotId: `slot_ai_${aiIdx + 1}`,
                role: "hero",
                afterSection: 0,
                kind: "ai",
                assetId: aiAsset.id,
                caption: sup.caption || "AI 定制封面配图"
              });
            } else {
              autoSlots.push({
                slotId: `slot_ai_${aiIdx + 1}`,
                role: "inline",
                afterSection: Math.min(Math.max(0, (critiqued.sections?.length || 1) - 1), sup.afterSection || 1),
                kind: "ai",
                assetId: aiAsset.id,
                caption: sup.caption || "AI 定制场景配图"
              });
            }
          }
        } catch {
          // Graceful skip if AI image fails, times out, or fails VLM QA without blocking the article.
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
      ...(explicitPlatform ? { targetPlatform: explicitPlatform, recommendedPlatform: explicitPlatform } : {}),
      ...(batchGroupId ? { batchGroupId } : {}),
      questionId: question.id,
      question: question.text,
      ...((sourceIdea || cleanIdea) ? { sourceIdea: str(sourceIdea || cleanIdea, 2000) } : {}),
      ...(cleanAudience ? { targetAudience: cleanAudience } : {}),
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
    const targetPlatforms = normalizeTargetPlatforms(Array.isArray(p?.platforms) ? p.platforms : (p?.platform ? [p.platform] : []));
    const total = targetPlatforms.length || 1;
    const batchGroupId = targetPlatforms.length > 0 ? randomUUID() : "";
    const startedAt = clock();
    stopping = false;
    progress = {
      done: 0,
      total,
      activeExpert: "planner",
      stage: "writing_articles",
      stageLabel: total > 1 ? `四位专家正在生成 ${total} 篇分平台专稿（0/${total}）` : "四位专家正在接力创作文章…",
      currentItem: q.text,
      currentPlatform: targetPlatforms[0] || "",
      estimatedRemainingSec: estimateRemainingSec(0, total, startedAt),
      startedAt
    };
    emit();
    const created = [];
    const avoidAngles = [];
    let heroLru = recentHeroAssetIds(15);
    try {
      const listPlatforms = targetPlatforms.length ? targetPlatforms : [""];
      for (let i = 0; i < listPlatforms.length; i++) {
        if (closed || stopping) break;
        const plat = listPlatforms[i];
        const platLabel = plat ? `${PLATFORM_DISPLAY[plat] || plat}专稿` : "";
        if (progress) {
          progress.currentPlatform = plat;
          progress.stageLabel = total > 1 ? `正在精修第 ${i + 1}/${total} 篇（${platLabel}）` : "四位专家正在接力创作文章…";
          progress.estimatedRemainingSec = estimateRemainingSec(i, total, startedAt);
          emit();
        }
        const art = await writeFor(q, {
          targetPlatform: plat,
          platformPersona: plat ? PLATFORM_PERSONAS[plat] : null,
          batchGroupId,
          avoidAngles: [...avoidAngles],
          avoidHeroAssetIds: heroLru.length ? [...heroLru] : null,
          onStage: (expertKey, detailText) => {
            if (progress) {
              progress.activeExpert = expertKey;
              progress.currentItem = platLabel ? `【${platLabel}】${detailText}` : detailText;
              emit();
            }
          }
        });
        created.push(art);
        if (art.title) avoidAngles.push(`${platLabel || "已写"}：${art.title}${art.expertReview?.plannerThesis ? `（${str(art.expertReview.plannerThesis, 30)}）` : ""}`);
        const heroId = (art.mediaSlots || []).find((s) => s.role === "hero")?.assetId;
        if (heroId) heroLru = pushRecentHero(heroLru, heroId);
        if (progress) {
          progress.done = created.length;
          progress.estimatedRemainingSec = estimateRemainingSec(created.length, total, startedAt);
          emit();
        }
      }
      return { articleId: created[0]?.id || "", articleIds: created.map((a) => a.id), batchGroupId };
    } finally {
      progress = null;
    }
  }
  function persistTopicVaultEntry({ topicKey, topicName, keywords = [], audience = "", sellingPoints = [], customDetail = "", assetIds = [] }) {
    const key = normalizeTopicKey(topicKey, topicName || (keywords || []).join(" "));
    const prev = state.topicVault.topics[key] || { topicKey: key, topicName: "", keywords: [], audience: "", sellingPoints: [], customDetail: "", assetIds: [], updatedAt: "" };
    const mergedKeywords = [...new Set([...(prev.keywords || []), ...(Array.isArray(keywords) ? keywords : [])].map((x) => str(x, 24)).filter(Boolean))].slice(0, 10);
    const mergedAssets = [...new Set([...(prev.assetIds || []), ...(Array.isArray(assetIds) ? assetIds : [])].map((x) => str(x, 120)).filter(Boolean))].slice(0, 16);
    const next = {
      topicKey: key,
      topicName: str(topicName, 24) || prev.topicName || "专项话题",
      keywords: mergedKeywords,
      audience: str(audience, 40) || prev.audience || "",
      sellingPoints: Array.isArray(sellingPoints) ? list(sellingPoints, 40, 8) : (prev.sellingPoints || []),
      customDetail: customDetail !== undefined ? str(customDetail, 200) : (prev.customDetail || ""),
      assetIds: mergedAssets,
      updatedAt: stamp()
    };
    state.topicVault.topics[key] = next;
    return next;
  }

  function resolvePhotoSummaryList(ids = [], { explicitPick = false } = {}) {
    const allAssets = mediaService.publicSnapshot?.().assets || [];
    const byId = new Map(allAssets.map((a) => [a.id, a]));
    const out = [];
    for (const rawId of ids) {
      const a = byId.get(rawId);
      if (!a) continue;
      out.push({
        refId: a.id,
        mediaKind: a.kind === "video_frame" ? "视频关键帧" : "实拍照片",
        summary: withoutPromptTokens(str(a.visionSummary || a.label || "现场实拍", 80)),
        width: Number(a.width) || 0,
        height: Number(a.height) || 0,
        dateConfidence: a.userTopicUpload ? "medium" : "low",
        ...(explicitPick ? { explicitPick: true } : {})
      });
    }
    return out;
  }

  function mergeLockedWithPool(primary = [], secondary = [], targetCount = 4) {
    const out = [];
    const seen = new Set();
    for (const item of primary) {
      if (!item?.refId || seen.has(item.refId)) continue;
      seen.add(item.refId);
      out.push(item);
    }
    for (const item of secondary) {
      if (out.length >= targetCount) break;
      if (!item?.refId || seen.has(item.refId)) continue;
      seen.add(item.refId);
      out.push(item);
    }
    return out;
  }

  async function prepareIdeaAlign(p = {}) {
    requireBrand();
    const rawIdea = String(p?.idea ?? "").trim();
    if (rawIdea.length < 10) throw fail("GEO_IDEA_TOO_SHORT", "请至少写 10 个字的核心想法，小睿才能帮你核对。");
    if (rawIdea.length > 2000) throw fail("GEO_IDEA_TOO_LONG", "核心想法最多 2000 字，请精简后再试。");
    if (typeof mediaService.quickSyncRecentFolders === "function") {
      await mediaService.quickSyncRecentFolders({ protectedIds: protectedAssetIds(), budgetMs: 1800 }).catch(() => {});
    }
    const localAlign = deriveLocalIdeaAlignment(rawIdea, state.brand);
    const existing = matchVaultTopic(rawIdea, state.topicVault);
    let aiAlign = null;
    if (typeof generateText === "function") {
      try {
        const alignInput = {
          公司: state.brand.name,
          产品和服务: fixBrandOcrTypos(state.brand.services),
          服务地区: state.brand.regions,
          老板想法: rawIdea
        };
        const alignPrompt = `${promptRef("geo.idea.align", 1)}${JSON.stringify(alignInput)}`;
        aiAlign = await generate("geo-idea-align", `对齐想法：${str(rawIdea, 24)}`, alignPrompt, (content) => {
          const parsed = parseJson(content);
          if (!parsed || typeof parsed !== "object") throw fail("GEO_AI_INVALID", "对齐建议解析失败");
          return parsed;
        });
      } catch {
        aiAlign = null;
      }
    }
    const topicName = str(aiAlign?.topicName, 16) || existing?.topicName || localAlign.topicName;
    const topicKey = existing?.key || localAlign.topicKey;
    const keywords = [...new Set([...(Array.isArray(aiAlign?.keywords) ? aiAlign.keywords : []), ...(localAlign.keywords || [])].map((x) => str(x, 16)).filter(Boolean))].slice(0, 6);
    const aiAudiences = Array.isArray(aiAlign?.audiences) ? aiAlign.audiences.map((x) => str(x, 20)).filter(Boolean).slice(0, 3) : [];
    const audiences = aiAudiences.length >= 2 ? aiAudiences : localAlign.audiences;
    const aiPoints = Array.isArray(aiAlign?.sellingPoints) ? aiAlign.sellingPoints.map((x) => str(x, 24)).filter(Boolean).slice(0, 4) : [];
    const sellingPoints = [...new Set([...(existing?.sellingPoints || []), ...(aiPoints.length >= 2 ? aiPoints : localAlign.sellingPoints)])].slice(0, 6);

    const vaultIds = (existing?.assetIds || []).filter((id) => isUsableVaultAsset(id));
    const retrieved = mediaService.retrievePhotosForQuestion({
      questionText: `${rawIdea} ${topicName} ${keywords.join(" ")}`,
      intentGroup: groupOf(rawIdea, state.brand.regions),
      limit: 4,
      strictTopicMatch: true,
      preferredAssetIds: new Set(vaultIds)
    });
    const matchedPhotoIds = [...new Set([...vaultIds, ...retrieved.map((r) => r.refId)])].slice(0, 6);
    const snapMedia = mediaService.publicSnapshot?.();
    const snapAssetsById = new Map((snapMedia?.assets || []).map((a) => [a.id, a]));
    const matchedPhotos = matchedPhotoIds.map((id) => {
      const meta = snapAssetsById.get(id);
      const pv = mediaService.resolveAssetPreview?.(id);
      const previewDataUrl = meta?.previewDataUrl || pv?.dataUrl || "";
      return {
        id,
        label: meta?.label || "实拍照片",
        visionSummary: meta?.visionSummary || "",
        width: Number(meta?.width) || Number(pv?.width) || 0,
        height: Number(meta?.height) || Number(pv?.height) || 0,
        rotation: Number(meta?.rotation) || 0,
        userTopicUpload: Boolean(meta?.userTopicUpload),
        previewDataUrl
      };
    }).filter((p) => Boolean(p.previewDataUrl));
    const rememberedPoints = (existing?.sellingPoints || []).filter((pt) => sellingPoints.includes(pt));
    const defaultAudience = existing?.audience && audiences.includes(existing.audience) ? existing.audience : audiences[0];
    const ideaOpt = optimizeUserIdea({
      rawIdea,
      brand: state.brand,
      topicName,
      keywords,
      audience: defaultAudience,
      sellingPoints: rememberedPoints.length ? rememberedPoints : sellingPoints.slice(0, 3),
      retrievedPhotos: matchedPhotos,
      folderLabel: snapMedia?.folderLabel || ""
    });
    const regionHint = Array.isArray(state.brand.regions) && state.brand.regions.length ? `${state.brand.regions[0]}具体地址与报到时间` : "具体地址与关键数字";
    return {
      topicKey,
      topicName,
      keywords,
      audiences,
      defaultAudience,
      sellingPoints,
      rememberedPoints,
      defaultCustomDetail: existing?.customDetail || "",
      detailLabel: str(aiAlign?.detailLabel, 14) || localAlign.detailLabel,
      detailHint: str(aiAlign?.detailHint, 60) || localAlign.detailHint || `例如：${regionHint}，写一次以后同话题自动带上`,
      matchedPhotoIds: matchedPhotos.map((p) => p.id),
      matchedPhotos,
      missingPhotos: matchedPhotos.length === 0,
      hasRemembered: Boolean(existing && (rememberedPoints.length > 0 || existing.customDetail || vaultIds.length > 0)),
      optimizedIdea: ideaOpt.optimizedIdea,
      wasOptimized: ideaOpt.wasOptimized,
      optimizeNote: ideaOpt.optimizeNote,
      isEventRecap: ideaOpt.isEventRecap,
      eventAnchor: ideaOpt.eventAnchor
    };
  }

  async function importTopicMedia(p = {}) {
    const topicKey = normalizeTopicKey(p.topicKey, p.topicName || "专项话题");
    const topicName = str(p.topicName, 24) || "专项话题";
    const keywords = list(p.keywords || [], 20, 6);
    let files = Array.isArray(p.filePaths) ? p.filePaths.map((x) => str(x, 1000)).filter(Boolean) : [];
    if (!files.length) {
      const picker = chooseTopicImages || chooseMediaFiles;
      if (typeof picker !== "function") throw fail("GEO_MEDIA_PICKER_UNAVAILABLE", "当前环境无法打开文件选择窗口。");
      files = await picker();
      if (!Array.isArray(files) || !files.length) return { topicKey, importedIds: [] };
    }
    const importedIds = [];
    await mediaService.importFiles(files.slice(0, 6), {
      sourceKind: "files",
      protectedIds: protectedAssetIds(),
      autoVision: false,
      extraTags: [topicName, ...keywords],
      markUserTopicUpload: true,
      onImportedIds: (ids) => importedIds.push(...ids),
      onPrivacyBlocked: purgePrivacyBlockedSlots
    });
    if (importedIds.length) {
      persistTopicVaultEntry({ topicKey, topicName, keywords, assetIds: importedIds });
    }
    return { topicKey, importedIds };
  }

  async function rotateMediaAsset(p = {}) {
    const assetId = str(p.assetId, 120);
    if (!assetId) throw fail("GEO_ACTION_INVALID", "未指定要旋转的图片。");
    if (typeof mediaService.rotateAsset !== "function") throw fail("GEO_MEDIA_UNAVAILABLE", "当前环境暂不支持旋转图片。");
    const deltaDeg = Number(p.deltaDeg) || 90;
    const rotated = await mediaService.rotateAsset(assetId, deltaDeg);
    for (const art of state.articles) {
      if ((art.mediaSlots || []).some((s) => s?.assetId === assetId)) {
        art.revision = (art.revision || 1) + 1;
        art.updatedAt = stamp();
        voidQueued(art);
      }
    }
    return rotated;
  }

  function deleteMediaAsset(p = {}) {
    const assetId = str(p.assetId, 120);
    if (!assetId) throw fail("GEO_ACTION_INVALID", "未指定要删除的图片。");
    if (typeof mediaService.removeAsset !== "function") throw fail("GEO_MEDIA_UNAVAILABLE", "当前环境暂不支持删除图片。");
    const res = mediaService.removeAsset(assetId);
    if (typeof mediaService.toggleCuratedAsset === "function" && (mediaService.getCuratedAssetIds?.() || []).includes(assetId)) {
      mediaService.toggleCuratedAsset(assetId, false);
    }
    for (const topic of Object.values(state.topicVault?.topics || {})) {
      if (Array.isArray(topic?.assetIds)) {
        topic.assetIds = topic.assetIds.filter((id) => id !== assetId);
      }
    }
    const busyArtIds = new Set(state.publications.filter((pub) => ["running", "queued"].includes(pub.status)).map((pub) => pub.articleId));
    for (const art of state.articles) {
      if (busyArtIds.has(art.id)) continue;
      if (Array.isArray(art.mediaSlots) && art.mediaSlots.some((s) => s?.assetId === assetId)) {
        art.mediaSlots = art.mediaSlots.filter((s) => s?.assetId !== assetId);
        art.revision = (art.revision || 1) + 1;
        art.updatedAt = stamp();
        voidQueued(art);
      }
    }
    return res;
  }

  function setCuratedMedia(p = {}) {
    const op = String(p?.op || "").trim();
    if (!["toggle", "add", "remove", "clear"].includes(op)) throw fail("GEO_ACTION_INVALID", "不支持这个精选操作。");
    if (op === "clear") {
      if (typeof mediaService.setCuratedAssets === "function") mediaService.setCuratedAssets([]);
      else if (typeof mediaService.toggleCuratedAsset === "function") {
        for (const id of [...(mediaService.getCuratedAssetIds?.() || [])]) mediaService.toggleCuratedAsset(id, false);
      }
    } else {
      const ids = Array.isArray(p?.assetIds) ? p.assetIds.map((x) => str(x, 120)).filter(Boolean).slice(0, 200) : [];
      if (typeof mediaService.toggleCuratedAsset === "function") {
        for (const id of ids) {
          if (op === "toggle") mediaService.toggleCuratedAsset(id);
          else mediaService.toggleCuratedAsset(id, op === "add");
        }
      } else if (typeof mediaService.setCuratedAssets === "function") {
        const cur = new Set(mediaService.getCuratedAssetIds?.() || []);
        for (const id of ids) {
          if (op === "toggle") { if (cur.has(id)) cur.delete(id); else cur.add(id); }
          else if (op === "add") cur.add(id);
          else cur.delete(id);
        }
        mediaService.setCuratedAssets([...cur]);
      }
    }
    const curatedIds = typeof mediaService.getCuratedAssetIds === "function" ? mediaService.getCuratedAssetIds() : [];
    return { curatedIds, curatedCount: curatedIds.length };
  }

  function clearTopicVault(p = {}) {
    if (p.all === true) {
      state.topicVault.topics = {};
      return { cleared: "all" };
    }
    const key = str(p.topicKey, 120);
    if (key && state.topicVault.topics[key]) {
      delete state.topicVault.topics[key];
      return { cleared: key };
    }
    return { cleared: "" };
  }

  function setBatchTopicMediaMode(p = {}) {
    const key = str(p.questionId || p.topicKey, 120);
    if (!key) throw fail("GEO_ACTION_INVALID", "未指定问题编号。");
    const mode = p.mode === "ai" ? "ai" : "auto";
    if (mode === "auto") delete state.topicVault.batchMediaModes[key];
    else state.topicVault.batchMediaModes[key] = mode;
    return { key, mode };
  }

  async function writeFromIdea(p = {}) {
    requireBrand();
    const rawIdea = String(p?.idea ?? "").trim();
    if (rawIdea.length < 10) throw fail("GEO_IDEA_TOO_SHORT", "请至少写 10 个字的核心想法，方便专家围绕你的观点展开。");
    if (rawIdea.length > 2000) throw fail("GEO_IDEA_TOO_LONG", "核心想法最多 2000 字，请精简后再生成。");
    const align = p?.alignment && typeof p.alignment === "object" ? p.alignment : null;
    const existingVault = matchVaultTopic(rawIdea, state.topicVault);
    let targetAudience = "";
    let confirmedSellingPoints = [];
    let customDetail = "";
    let lockedPhotos = null;
    let noLibraryTopUp = false;
    let forceAiHeroCover = false;
    let strictTopicMatch = true;

    const hasCuratedPool = (mediaService?.getCuratedAssetIds?.() || []).length > 0;
    const targetPhotoCount = expertPlanText ? 5 : 4;
    const localMeta = deriveLocalIdeaAlignment(rawIdea, state.brand);
    let topicNameForOpt = localMeta.topicName;
    let keywordsForOpt = localMeta.keywords;
    if (align) {
      const topicKey = normalizeTopicKey(align.topicKey, align.topicName || rawIdea);
      const topicName = str(align.topicName, 24) || localMeta.topicName;
      const keywords = list(align.keywords || [], 20, 6);
      topicNameForOpt = topicName;
      keywordsForOpt = keywords;
      targetAudience = str(align.audience, 40);
      confirmedSellingPoints = list(align.sellingPoints || [], 40, 8);
      customDetail = str(align.customDetail, 200);
      const chosenIds = align.mediaChoice === "photo" && Array.isArray(align.selectedPhotoIds)
        ? align.selectedPhotoIds.map((x) => str(x, 120)).filter(Boolean)
        : [];
      persistTopicVaultEntry({
        topicKey,
        topicName,
        keywords,
        audience: targetAudience,
        sellingPoints: confirmedSellingPoints,
        customDetail,
        assetIds: align.saveAssetIds ? chosenIds.filter((id) => existingVault?.assetIds?.includes(id) || (mediaService.publicSnapshot?.().assets || []).some((a) => a.id === id && a.userTopicUpload)) : []
      });
      if (align.mediaChoice === "ai") {
        lockedPhotos = [];
        noLibraryTopUp = true;
        forceAiHeroCover = true;
      } else if (chosenIds.length > 0) {
        lockedPhotos = resolvePhotoSummaryList(chosenIds, { explicitPick: true });
        noLibraryTopUp = true;
      } else {
        lockedPhotos = [];
        noLibraryTopUp = true;
        forceAiHeroCover = true;
      }
    } else if (existingVault) {
      targetAudience = existingVault.audience || "";
      confirmedSellingPoints = existingVault.sellingPoints || [];
      customDetail = existingVault.customDetail || "";
      const vaultIds = (existingVault.assetIds || []).filter((id) => isUsableVaultAsset(id));
      if (vaultIds.length) {
        lockedPhotos = resolvePhotoSummaryList(vaultIds, { explicitPick: true });
        noLibraryTopUp = !hasCuratedPool;
      }
    }
    const candidateIdea = str(align?.optimizedIdea, 2000) || rawIdea;
    const snapFolderLabel = mediaService.publicSnapshot?.()?.folderLabel || "";
    const ideaOpt = optimizeUserIdea({
      rawIdea: candidateIdea,
      originalRawIdea: rawIdea,
      brand: state.brand,
      topicName: topicNameForOpt,
      keywords: keywordsForOpt,
      audience: targetAudience,
      sellingPoints: confirmedSellingPoints.length ? confirmedSellingPoints : localMeta.sellingPoints.slice(0, 3),
      retrievedPhotos: lockedPhotos || [],
      folderLabel: snapFolderLabel
    });
    if (ideaOpt.isEventRecap && !confirmedSellingPoints.length) {
      confirmedSellingPoints = localMeta.sellingPoints.slice(0, 3);
    }

    const q = { id: `idea_${randomUUID().slice(0, 8)}`, text: ideaOpt.anchorQuestion, group: ideaOpt.isEventRecap ? "本地" : "观点" };
    const targetPlatforms = normalizeTargetPlatforms(p?.platforms);
    const listPlatforms = targetPlatforms.length ? targetPlatforms : [""];
    const total = listPlatforms.length;
    const batchGroupId = targetPlatforms.length > 0 ? randomUUID() : "";
    const startedAt = clock();
    stopping = false;
    progress = {
      done: 0,
      total,
      activeExpert: "planner",
      stage: "writing_articles",
      stageLabel: total > 1 ? `四位专家正在围绕你的想法生成 ${total} 篇分平台专稿（0/${total}）` : "四位专家正在围绕你的想法创作…",
      currentItem: q.text,
      currentPlatform: listPlatforms[0] || "",
      estimatedRemainingSec: estimateRemainingSec(0, total, startedAt),
      startedAt
    };
    emit();
    let heroLru = recentHeroAssetIds(15);
    const shouldAllocatePrePools = !forceAiHeroCover && typeof mediaService?.allocateBatchMediaPools === "function" && (
      (!lockedPhotos && total > 1)
      || (Boolean(lockedPhotos) && !noLibraryTopUp && lockedPhotos.length < targetPhotoCount)
    );
    const prePools = shouldAllocatePrePools
      ? mediaService.allocateBatchMediaPools(
          listPlatforms.map(() => ({ questionText: rawIdea, intentGroup: "观点" })),
          { recentUsedAssetCounts: recentUsedAssetCounts(), photosPerArticle: targetPhotoCount, avoidHeroAssetIds: heroLru }
        )
      : null;
    const created = [];
    const avoidAngles = [];
    try {
      for (let i = 0; i < listPlatforms.length; i++) {
        if (closed || stopping) break;
        const plat = listPlatforms[i];
        const platLabel = plat ? `${PLATFORM_DISPLAY[plat] || plat}专稿` : "";
        if (progress) {
          progress.currentPlatform = plat;
          progress.stageLabel = total > 1 ? `正在精修第 ${i + 1}/${total} 篇（${platLabel}）` : "四位专家正在围绕你的想法创作…";
          progress.estimatedRemainingSec = estimateRemainingSec(i, total, startedAt);
          emit();
        }
        const article = await writeFor(q, {
          idea: ideaOpt.optimizedIdea,
          sourceIdea: rawIdea,
          isEventRecap: ideaOpt.isEventRecap,
          eventAnchor: ideaOpt.eventAnchor,
          targetAudience,
          confirmedSellingPoints,
          customDetail,
          lockedPhotos: lockedPhotos
            ? (prePools?.[i]?.length ? mergeLockedWithPool(lockedPhotos, prePools[i], Math.max(targetPhotoCount, lockedPhotos.length)) : lockedPhotos)
            : (prePools?.[i]?.length ? prePools[i] : null),
          noLibraryTopUp,
          forceAiHeroCover,
          strictTopicMatch,
          targetPlatform: plat,
          platformPersona: plat ? PLATFORM_PERSONAS[plat] : null,
          batchGroupId,
          avoidAngles: [...avoidAngles],
          avoidHeroAssetIds: heroLru.length ? [...heroLru] : null,
          onStage: (expertKey, detailText) => {
            if (progress) {
              progress.activeExpert = expertKey;
              progress.currentItem = platLabel ? `【${platLabel}】${detailText}` : detailText;
              emit();
            }
          }
        });
        created.push(article);
        if (article.title) avoidAngles.push(`${platLabel || "已写"}：${article.title}${article.expertReview?.plannerThesis ? `（${str(article.expertReview.plannerThesis, 30)}）` : ""}`);
        const heroId = (article.mediaSlots || []).find((s) => s.role === "hero")?.assetId;
        if (heroId) heroLru = pushRecentHero(heroLru, heroId);
        if (progress) {
          progress.done = created.length;
          progress.estimatedRemainingSec = estimateRemainingSec(created.length, total, startedAt);
          emit();
        }
      }
      return { articleId: created[0]?.id || "", articleIds: created.map((a) => a.id), batchGroupId };
    } finally {
      progress = null;
    }
  }

  async function rewriteArticleSection(p = {}) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    const norm = normalizeStructuredArticle(article);
    const secIdx = Math.max(0, Math.min((norm.sections || []).length - 1, Number(p.sectionIndex) || 0));
    const targetSec = norm.sections[secIdx];
    if (!targetSec) throw fail("GEO_ACTION_INVALID", "没有找到要改写的段落。");
    const modeMap = { colloquial: "更口语", short: "更简短", local: "加本地服务细节" };
    const modeLabel = modeMap[str(p.mode, 20)] || "更口语";
    const rewriteInput = {
      文章标题: norm.title,
      目标读者: article.targetAudience || "",
      服务地区: state.brand.regions,
      改写要求: modeLabel,
      当前小节: targetSec
    };
    const prompt = `${promptRef("geo.section.rewrite", 1)}${JSON.stringify(rewriteInput)}`;
    const rewritten = await generate("geo-section-rewrite", `改写段落：${str(targetSec.heading || norm.title, 20)}`, prompt, (content) => {
      const parsed = parseJson(content);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.paragraphs)) {
        throw fail("GEO_AI_INVALID", "段落改写返回不完整，请再试一次。");
      }
      return parsed;
    });
    const nextSections = norm.sections.map((sec, idx) => (idx === secIdx ? {
      heading: str(rewritten.heading || sec.heading, 80),
      paragraphs: (rewritten.paragraphs || []).map((t) => str(t, 1800)).filter(Boolean),
      bullets: Array.isArray(rewritten.bullets) ? rewritten.bullets.map((b) => str(b, 320)).filter(Boolean) : (sec.bullets || [])
    } : sec));
    saveArticle({
      id: article.id,
      title: norm.title,
      body: norm.body,
      sections: nextSections,
      summary: norm.summary,
      table: norm.table,
      chart: norm.chart,
      charts: norm.charts,
      faq: norm.faq,
      mediaSlots: norm.mediaSlots,
      coverMode: norm.coverMode
    });
    return { articleId: article.id, sectionIndex: secIdx };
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
    // Remember newly filled concrete detail into topicVault when the user resolves a 【待填】 placeholder.
    if (article.sourceIdea && /【待(?:填|确认)[^】]*】/.test(article.body || "")) {
      const matched = matchVaultTopic(article.sourceIdea, state.topicVault);
      if (matched && !matched.customDetail) {
        const oldMatches = [...String(article.body || "").matchAll(/【待(?:填|确认)[^】]*】/g)];
        const stillMatches = new Set([...String(nextNorm.body || "").matchAll(/【待(?:填|确认)[^】]*】/g)].map((m) => m[0]));
        const resolved = oldMatches.find((m) => !stillMatches.has(m[0]));
        if (resolved) {
          const lineWithNew = String(nextNorm.body || "").split(/\n+/).find((l) => l.length >= 6 && l.length <= 160 && !/【待/.test(l) && !(article.body || "").includes(l));
          if (lineWithNew) matched.customDetail = str(lineWithNew, 160);
        }
      }
    }
    article.history = [...(article.history || []), { revision: article.revision, title: article.title, body: article.body }].slice(-20);
    Object.assign(article, nextNorm, { revision: article.revision + 1, updatedAt: stamp() });
    voidQueued(article);
  }
  function rebindArticleMedia(p) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    const oldHeroId = (article.mediaSlots || []).find((s) => s?.role === "hero" && s.assetId)?.assetId || "";
    const avoidHeroes = pushRecentHero(recentHeroAssetIds(15), oldHeroId);
    const slots = mediaService.autoBindArticleMedia(article, {
      usedAssetCounts: recentUsedAssetCounts(article.id),
      avoidHeroAssetIds: avoidHeroes
    });
    saveArticle({ id: article.id, title: article.title, body: article.body, sections: article.sections, summary: article.summary, table: article.table, chart: article.chart, charts: article.charts, faq: article.faq, mediaSlots: slots, coverMode: article.coverMode });
  }
  function copyWechatArticle(p) {
    const article = need(state.articles, p.id, "没有找到这篇文章。");
    if (typeof copyRichHtml !== "function") throw fail("GEO_CLIPBOARD_UNAVAILABLE", "当前环境暂不支持富文本剪贴板复制。");
    const payload = buildWechatInlineHtml({
      article,
      resolveAssetDataUrl: mediaService.resolveAssetDataUrl,
      resolveAssetMeta: mediaService.resolveAssetPreview,
      brand: state.brand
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
    if (article.targetPlatform === "wechat_mp") {
      throw fail("GEO_PLATFORM_LOCKED", "这是微信公众号专稿，请点「一键复制公众号排版」到公众号后台粘贴。");
    }
    const targets = Array.isArray(p.targets) ? p.targets : [];
    if (!targets.length) throw fail("GEO_TARGET_REQUIRED", "请选择要发到哪个账号。");
    const checked = targets.map(({ platform, accountId }) => {
      if (article.targetPlatform && platform !== article.targetPlatform) {
        const lockName = PLATFORM_DISPLAY[article.targetPlatform] || article.targetPlatform;
        throw fail("GEO_PLATFORM_LOCKED", `这篇是【${lockName}专稿】，只能发到${lockName}账号，不能串发其他平台。`);
      }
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
    if (added > 0 && state.plan && state.plan.status === "ready") {
      const donePlats = new Set(checked.map((c) => c.platform));
      state.plan.items = state.plan.items.filter((row) => !(row.articleId === article.id && donePlats.has(row.platform)));
      reconcileReadyPlan();
    }
    setImmediate(() => void pump());
    return { added };
  }

  function publishBatchMatched(p = {}) {
    const batchGroupId = str(p?.batchGroupId, 120);
    const idSet = new Set(Array.isArray(p?.articleIds) ? p.articleIds.map((x) => str(x, 120)).filter(Boolean) : []);
    const matched = state.articles.filter((a) => (batchGroupId && a.batchGroupId === batchGroupId) || (idSet.size > 0 && idSet.has(a.id)));
    if (!matched.length) throw fail("GEO_NOT_FOUND", "没有找到这批待发布的专稿。");
    const pool = publishingAccounts();
    let added = 0;
    let wechatCount = 0;
    const skippedNoAccount = [];
    for (const article of matched) {
      const plat = article.targetPlatform || article.recommendedPlatform || "";
      if (plat === "wechat_mp") {
        wechatCount += 1;
        continue;
      }
      if (!plat) continue;
      const channel = channels.find((item) => item.id === plat);
      if (!channel?.available) {
        skippedNoAccount.push(PLATFORM_DISPLAY[plat] || plat);
        continue;
      }
      const account = pool.find((acc) => acc.platform === plat);
      if (!account) {
        skippedNoAccount.push(PLATFORM_DISPLAY[plat] || plat);
        continue;
      }
      if (channel.titleLimit && article.title.length > channel.titleLimit) {
        throw fail("GEO_TITLE_TOO_LONG", `《${article.title}》在${channel.name}标题最多 ${channel.titleLimit} 个字，请先改短。`);
      }
      if (sentBefore(account, article)) continue;
      state.publications.push({
        id: randomUUID(),
        articleId: article.id,
        revision: article.revision,
        title: article.title,
        platform: plat,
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
      added += 1;
    }
    const missingUnique = [...new Set(skippedNoAccount)];
    if (added === 0 && missingUnique.length > 0 && wechatCount === 0) {
      throw fail("GEO_ACCOUNT_REQUIRED", `以下平台还没登录账号：${missingUnique.join("、")}，请先去账号页扫码登录。`);
    }
    if (state.plan && state.plan.status === "ready") {
      state.plan.items = state.plan.items.filter((row) => !isPlanItemDispatched(row));
      reconcileReadyPlan();
    }
    if (added > 0) setImmediate(() => void pump());
    return { added, wechatCount, skippedNoAccount: missingUnique };
  }

  // Never repeat the same or near-duplicate question within a batch; balance intent groups and prioritize fresh media topics.
  function pickQuestions(count, { onlyUnwritten = false } = {}) {
    const now = clock(), stats = computeStats(state, now);
    const recentHit = (question) => (stats.questions[question.id] || []).some((rank) => rank === "top" || rank === "mention");
    const versions = (question) => state.articles.filter((item) => item.questionId === question.id).length;
    const recentFocus = (mediaService.publicSnapshot?.().recentFocus || []).filter(Boolean);
    const matchesFocus = (question) => recentFocus.some((topic) => topic.length >= 2 && question.text.includes(topic.replace(/^\d+[.、]/u, ""))) ? 0 : 1;
    const candidates = onlyUnwritten ? state.questions.filter((q) => versions(q) === 0) : state.questions;
    const ranked = [...candidates].sort((a, b) => (versions(a) > 0) - (versions(b) > 0)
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
      const lockedPlat = article?.targetPlatform && article.targetPlatform !== "wechat_mp" ? article.targetPlatform : "";
      if (lockedPlat) {
        const samePlatAccounts = pool.filter((account) => account.platform === lockedPlat);
        const account = samePlatAccounts[index % (samePlatAccounts.length || 1)];
        Object.assign(item, { accountId: account?.id || "", platform: lockedPlat, due: slots[index].due });
        return;
      }
      const fits = pool.filter((account) => { const limit = channels.find((channel) => channel.id === account.platform)?.titleLimit; return !limit || !article || article.title.length <= limit; });
      const account = (fits.length ? fits : pool)[index % (fits.length || pool.length || 1)];
      Object.assign(item, { accountId: account?.id || "", platform: account?.platform || "", due: slots[index].due });
    });
  }
  function planWeek(p = {}) {
    if (busy) throw fail("GEO_BUSY", "上一件事还没做完，请稍等。");
    requireBrand();
    const targetPlatforms = normalizeTargetPlatforms(p?.platforms);
    const multiPlatformMode = targetPlatforms.length > 0;
    const explicitQIds = Array.isArray(p?.questionIds) ? p.questionIds.map((x) => str(x, 120)).filter(Boolean) : [];
    const targetQuestionCount = explicitQIds.length
      ? explicitQIds.length
      : Math.max(1, Math.min(15, Number(p?.questionCount || p?.count) || WEEK_SIZE));
    const autoExpand = !explicitQIds.length && (p?.autoExpandQuestions === true || (p?.autoSuggestIfEmpty === true && !state.questions.length));
    if (!state.questions.length && !autoExpand) throw fail("GEO_QUESTION_REQUIRED", "还没有问题，先加几个客户会问的问题。");
    if (!multiPlatformMode && !publishingAccounts().length) throw fail("GEO_ACCOUNT_REQUIRED", "还没有登录发文章的平台，先扫码登录一个。");
    if (state.plan && ["writing", "ready"].includes(state.plan.status) && state.plan.items.length) throw fail("GEO_PLAN_OPEN", "上一批内容还没确认，先确认或者放弃它。");
    if (usage().ai >= AI_DAILY_LIMIT) throw fail("GEO_AI_LIMIT", `今天已经用了 ${AI_DAILY_LIMIT} 次 AI 写作，明天再来。`);
    const onlyUnwritten = autoExpand || p?.skipWritten === true;
    const initialPicked = explicitQIds.length
      ? explicitQIds.map((qid) => state.questions.find((q) => q.id === qid)).filter(Boolean)
      : (state.questions.length ? pickQuestions(targetQuestionCount, { onlyUnwritten }) : []);
    const platformFactor = multiPlatformMode ? targetPlatforms.length : 1;
    const plannedTotalArticles = (autoExpand ? targetQuestionCount : initialPicked.length) * platformFactor;
    const batchGroupId = multiPlatformMode ? randomUUID() : "";
    const startedAt = clock();
    state.plan = { id: randomUUID(), createdAt: stamp(), status: "writing", total: plannedTotalArticles, items: [], message: "" };
    busy = "planning";
    progress = {
      done: 0,
      total: plannedTotalArticles,
      activeExpert: "visual",
      stage: "syncing_media",
      stageLabel: "1/4 配图导演正在整理照片/视频，准备精挑素材…",
      currentItem: "",
      estimatedRemainingSec: estimateRemainingSec(0, plannedTotalArticles, startedAt),
      startedAt
    };
    stopping = false;
    commit();
    running = (async () => {
      try {
        if (mediaService?.quickSyncRecentFolders) {
          try { await mediaService.quickSyncRecentFolders({ protectedIds: protectedAssetIds(), budgetMs: 4000 }); } catch {}
        }
        if (mediaService?.syncContentEngineLibrary) {
          const curSources = mediaService?.publicSnapshot?.().sources || [];
          if (!curSources.length || curSources.some((s) => s.kind === "main_library")) {
            try { await mediaService.syncContentEngineLibrary(); } catch {}
          }
        }
        const mediaSnap = mediaService?.publicSnapshot?.();
        if (mediaSnap?.aiAvailable && (mediaSnap.assets || []).some((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.detached && !a.visionIndexed)) {
          try { await mediaService.indexUnanalyzedAssets({ maxBatches: 10 }); } catch {}
        }
        let picked = initialPicked;
        if (autoExpand && picked.length < targetQuestionCount && !closed && !stopping) {
          progress = {
            done: 0,
            total: targetQuestionCount * platformFactor,
            activeExpert: "planner",
            stage: "expanding_questions",
            stageLabel: "2/4 选题总编正在结合新图和业务出好题…",
            currentItem: "",
            estimatedRemainingSec: estimateRemainingSec(0, targetQuestionCount * platformFactor, startedAt),
            startedAt
          };
          commit();
          for (let round = 0; round < 2 && picked.length < targetQuestionCount && !closed && !stopping; round++) {
            try {
              await suggestQuestions();
              picked = pickQuestions(targetQuestionCount, { onlyUnwritten });
              state.plan.total = picked.length * platformFactor;
              if (progress) progress.total = picked.length * platformFactor;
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
          const activePlatforms = [...new Set(publishingAccounts().map((a) => a.platform).filter((id) => PLATFORM_PERSONAS[id]))];
          const personaPool = activePlatforms.length > 1
            ? activePlatforms
            : Object.keys(PLATFORM_PERSONAS);
          const explicitPersona = p?.platformPersona && PLATFORM_PERSONAS[p.platformPersona] ? PLATFORM_PERSONAS[p.platformPersona] : null;
          const allSiblings = picked.map((q) => q.text);

          // Build flat task list: in multiPlatformMode each question expands across all selected platforms (N x M).
          const tasks = [];
          picked.forEach((question, qIdx) => {
            if (multiPlatformMode) {
              targetPlatforms.forEach((plat) => {
                tasks.push({ question, qIdx, targetPlatform: plat, persona: PLATFORM_PERSONAS[plat] || PLATFORM_PERSONAS.toutiao });
              });
            } else {
              const persona = explicitPersona || PLATFORM_PERSONAS[personaPool[qIdx % personaPool.length]] || PLATFORM_PERSONAS.toutiao;
              tasks.push({ question, qIdx, targetPlatform: "", persona });
            }
          });
          const totalTasks = tasks.length;
          state.plan.total = totalTasks;
          progress = {
            done: 0,
            total: totalTasks,
            activeExpert: "visual",
            stage: "allocating_media",
            stageLabel: `3/4 配图导演正在为 ${totalTasks} 篇专稿分配错峰高清图…`,
            currentItem: "",
            estimatedRemainingSec: estimateRemainingSec(0, totalTasks, startedAt),
            startedAt
          };
          commit();

          const recentCounts = recentUsedAssetCounts();
          let batchHeroLru = recentHeroAssetIds(15);
          const hardExclude = new Set();
          const eligibleCount = mediaSnap?.visionTotalCount ?? (mediaSnap?.assets || []).filter((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.detached).length;
          const photosPerArticle = expertPlanText && eligibleCount >= totalTasks * 5 ? 5 : 4;
          const lockedPools = mediaService?.allocateBatchMediaPools
            ? mediaService.allocateBatchMediaPools(
                tasks.map((t) => ({ questionText: t.question.text, intentGroup: groupOf(t.question.text, state.brand.regions) })),
                { recentUsedAssetCounts: recentCounts, hardExcludeAssetIds: hardExclude, photosPerArticle, avoidHeroAssetIds: batchHeroLru }
              )
            : tasks.map(() => []);
          const curatedSet = new Set(mediaService?.getCuratedAssetIds?.() || []);
          for (const pool of lockedPools) {
            for (const ph of pool) if (ph?.refId && !curatedSet.has(ph.refId)) hardExclude.add(ph.refId);
          }

          const resultsByIndex = new Array(totalTasks).fill(null);
          let firstError = null;
          let completedTotal = 0;
          const concurrency = Math.min(3, picked.length);
          let qCursor = 0;

          progress = {
            done: 0,
            total: totalTasks,
            activeExpert: "writer",
            stage: "writing_articles",
            stageLabel: `4/4 四位专家正在合作写稿与精排（已完成 0/${totalTasks} 篇）`,
            currentItem: picked[0]?.text || "",
            currentPlatform: tasks[0]?.targetPlatform || "",
            estimatedRemainingSec: estimateRemainingSec(0, totalTasks, startedAt),
            startedAt
          };
          commit();

          const runQuestionWorker = async () => {
            while (qCursor < picked.length && !closed && !stopping) {
              const qIdx = qCursor++;
              const question = picked[qIdx];
              const vaultHit = matchVaultTopic(question.text, state.topicVault);
              const batchMode = state.topicVault?.batchMediaModes?.[question.id] || "auto";
              const vaultIds = (vaultHit?.assetIds || []).filter((id) => isUsableVaultAsset(id));
              const forceAiBatch = batchMode === "ai";
              const siblingQuestions = allSiblings.filter((_, sIdx) => sIdx !== qIdx);
              const qTaskIndices = tasks.map((t, i) => (t.qIdx === qIdx ? i : -1)).filter((i) => i >= 0);
              const avoidAngles = [];

              for (const taskIdx of qTaskIndices) {
                if (closed || stopping) break;
                const task = tasks[taskIdx];
                const hasCuratedPool = curatedSet.size > 0;
                const vaultSummaries = vaultIds.length ? resolvePhotoSummaryList(vaultIds, { explicitPick: true }) : [];
                const taskPool = lockedPools[taskIdx] || [];
                const locked = forceAiBatch
                  ? []
                  : (vaultSummaries.length
                    ? (hasCuratedPool ? mergeLockedWithPool(vaultSummaries, taskPool, Math.max(photosPerArticle, vaultSummaries.length)) : vaultSummaries)
                    : taskPool);
                const lockedSet = new Set(locked.map((lp) => lp.refId));
                const excludedForThis = new Set([...hardExclude].filter((id) => !lockedSet.has(id)));
                const platLabel = task.targetPlatform ? `${PLATFORM_DISPLAY[task.targetPlatform] || task.targetPlatform}专稿` : "";

                const priorTaskLeadIds = [];
                for (let pIdx = taskIdx - 1; pIdx >= 0; pIdx--) {
                  const leadRef = lockedPools[pIdx]?.[0]?.refId;
                  if (leadRef && !priorTaskLeadIds.includes(leadRef)) priorTaskLeadIds.push(leadRef);
                }
                const taskAvoidHeroes = [...new Set([...batchHeroLru, ...priorTaskLeadIds])];
                const execWrite = () => writeFor(question, {
                  lockedPhotos: locked,
                  noLibraryTopUp: forceAiBatch || (vaultIds.length > 0 && !hasCuratedPool),
                  forceAiHeroCover: forceAiBatch,
                  targetAudience: vaultHit?.audience || "",
                  confirmedSellingPoints: vaultHit?.sellingPoints || [],
                  customDetail: vaultHit?.customDetail || "",
                  targetPlatform: task.targetPlatform,
                  platformPersona: task.persona,
                  batchGroupId,
                  avoidAngles: [...avoidAngles],
                  avoidHeroAssetIds: taskAvoidHeroes.length ? taskAvoidHeroes : null,
                  siblingQuestions,
                  excludedAssetIds: excludedForThis,
                  onStage: (expertKey, detailText) => {
                    if (progress) {
                      progress.activeExpert = expertKey;
                      progress.currentPlatform = task.targetPlatform;
                      progress.currentItem = platLabel ? `【${platLabel}】${detailText}` : detailText;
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
                      await new Promise((r) => setTimeout(r, 1500 + (taskIdx % 4) * 600));
                      if (closed || stopping) return;
                      article = await execWrite();
                    } else {
                      throw err;
                    }
                  }
                  if (article.title) {
                    avoidAngles.push(`${platLabel || "已写"}：${article.title}${article.expertReview?.plannerThesis ? `（${str(article.expertReview.plannerThesis, 30)}）` : ""}`);
                  }
                  const plannedHeroId = (article.mediaSlots || []).find((s) => s.role === "hero")?.assetId;
                  if (plannedHeroId) batchHeroLru = pushRecentHero(batchHeroLru, plannedHeroId);
                  // wechat_mp articles stay in state.articles for one-click copy rather than auto-publish plan items.
                  if (task.targetPlatform !== "wechat_mp") {
                    resultsByIndex[taskIdx] = { id: randomUUID(), articleId: article.id, accountId: "", platform: task.targetPlatform || "", due: "" };
                    state.plan.items = resultsByIndex.filter(Boolean);
                  }
                  completedTotal += 1;
                  if (progress) {
                    progress.done = completedTotal;
                    progress.activeExpert = "critic";
                    progress.currentPlatform = task.targetPlatform;
                    progress.estimatedRemainingSec = estimateRemainingSec(completedTotal, totalTasks, startedAt);
                    progress.stageLabel = `4/4 四位专家正在合作写稿与精排（已完成 ${completedTotal}/${totalTasks} 篇）`;
                    progress.currentItem = `审校主编已完成${platLabel ? `【${platLabel}】` : ""}《${str(article.title, 22)}》`;
                  }
                  commit();
                } catch (error) {
                  if (!firstError) firstError = error;
                  if (error?.code !== "GEO_STOPPED") {
                    report({ platform: "geo_ai", clickedAt: "" }, /^(GEO|AI|API_KEY|PROVIDER_GATEWAY)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_PLAN_WRITE_FAILED", { step: "plan_week" });
                  }
                }
              }
            }
          };

          await Promise.allSettled(Array.from({ length: concurrency }, () => runQuestionWorker()));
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
    const article = state.articles.find((row) => row.id === item.articleId);
    const plat = String(p.platform || "");
    if (article?.targetPlatform && plat !== article.targetPlatform) {
      const lockName = PLATFORM_DISPLAY[article.targetPlatform] || article.targetPlatform;
      throw fail("GEO_PLATFORM_LOCKED", `这篇是【${lockName}专稿】，只能绑定${lockName}账号。`);
    }
    const account = activeAccount(String(p.accountId || ""), plat);
    Object.assign(item, { accountId: account.id, platform: account.platform });
  }
  // One confirmation for the whole week: each article's exact text, its account and its day.
  function confirmPlan() {
    const plan = state.plan;
    if (!plan || plan.status !== "ready" || !plan.items.length) throw fail("GEO_PLAN_NONE", "没有等你确认的内容。");
    const checked = plan.items.map((item) => {
      const article = need(state.articles, item.articleId, "有一篇文章已经删了，请重新排一次。");
      if (article.targetPlatform && item.platform !== article.targetPlatform) {
        const lockName = PLATFORM_DISPLAY[article.targetPlatform] || article.targetPlatform;
        throw fail("GEO_PLATFORM_LOCKED", `《${article.title}》是【${lockName}专稿】，只能发到${lockName}账号。`);
      }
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
    else if (!autoCheck()) recheck();
  }
  // 自动复查, only when the user turned it on: asks with the assistants signed in, never writes nor publishes. Publishing
  // and look-ups under way go first.
  function autoCheck() {
    if (checking || !state.brand.name || state.publications.some((item) => item.status === "queued")) return false;
    const step = autoStep(state, clock(), engines.filter((engine) => accountList().some((item) => item.platform === engine && item.status === "active")));
    if (!step) return false;
    try { checkVisibility({ ...step, auto: true }); }
    catch { return false; }
    for (const id of step.articleIds || []) state.track.followed[id] = stamp();
    commit();
    return true;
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
        const assetMetaById = new Map((mediaService.publicSnapshot?.().assets || []).map((a) => [a.id, a]));
        richPayload = buildPublishPayload({
          article: item.approved,
          platform: item.platform,
          resolveAssetFile: mediaService.resolveAssetFile,
          resolveAssetText: (assetId) => {
            const a = assetMetaById.get(assetId);
            return a ? [a.visionSummary, a.label, ...(a.tags || [])].filter(Boolean).join(" ") : "";
          },
          strictMedia: true
        });
      }
      const result = await adapter.publish({ platform: item.platform, profileDir: accounts.profileDir(item.accountId), title: item.approved.title, body: item.approved.body, richPayload, aiWritten: false, exclusiveFirstPublish: Boolean(item.platform === "toutiao" && article.targetPlatform === "toutiao"),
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
      if (status === "public") { relink(); succeed("geo_publish"); }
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
      && !row.lookupEnded && (!row.retryAt || Date.parse(row.retryAt) <= now) && checkDueAt(row) <= now)
      .concat(state.publications.filter((row) => active.has(row.accountId) && linkDue(row, now)));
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
      if (closed) return;
      if (item.status === "public") settleLink(item, result);
      else settleChecked(item, result);
    })).finally(() => {
      if (!closed) { relink(); commit(); }
      checking = null;
    });
  }
  const linkDue = (row, now) => row.status === "public" && !row.url && Boolean(row.clickedAt) && now - Date.parse(row.clickedAt) < LINK_FOR
    && (row.linkTries || 0) < LINK_TRIES && (!row.linkRetryAt || Date.parse(row.linkRetryAt) <= now);
  // The article is out, that is settled: only its link is filled in, and nothing read here changes its status.
  function settleLink(item, result) {
    if (result?.status === "signed_out") return void accounts.markSignedOut?.(item.accountId);
    if (result?.status === "unsupported") return void Object.assign(item, { linkTries: LINK_TRIES });
    const url = str(result?.url, 3000), key = articleKey(url);
    if (result?.status === "public" && key.startsWith(`${item.platform}:`) && !state.publications.some((row) => row.id !== item.id && articleKey(row.url) === key)) return void Object.assign(item, { url });
    Object.assign(item, { linkTries: (item.linkTries || 0) + 1, linkRetryAt: new Date(clock() + LINK_GAP).toISOString() });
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
    if (p.outcome === "public") { relink(); succeed("geo_publish"); }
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
    if (item.status !== "public" && item.status !== "reviewing") throw fail("GEO_PUBLICATION_SETTLED", "只有已发布且你已在平台手动删除的文章，才能用此功能重发。");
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

  function buildWinnerAnalysisFromRuns(question, inspectedByUrl = new Map(), seededOnly = false) {
    const qId = question.id;
    const latestByEngine = new Map();
    for (const run of state.visibilityRuns) {
      if (run.questionId !== qId || run.status !== "completed") continue;
      const eng = run.engine || "doubao";
      const prev = latestByEngine.get(eng);
      if (!prev || (Date.parse(prev.finishedAt || "") || 0) <= (Date.parse(run.finishedAt || "") || 0)) {
        latestByEngine.set(eng, run);
      }
    }
    const mergedMap = new Map();
    const normUrl = (raw) => {
      try { const u = new URL(raw); u.hash = ""; return u.href; } catch { return ""; }
    };
    for (const [eng, run] of latestByEngine.entries()) {
      (run.references || []).forEach((ref, idx) => {
        const cleanUrl = normUrl(ref?.url || "");
        const title = withoutPromptTokens(str(ref?.title || "", 160));
        const key = cleanUrl || `title:${title}`;
        if (!key || key === "title:") return;
        const hit = mergedMap.get(key);
        if (hit) {
          if (!hit.engines.includes(eng)) hit.engines.push(eng);
          if (idx < hit.firstIdx) hit.firstIdx = idx;
          if (!hit.title && title) hit.title = title;
        } else {
          mergedMap.set(key, {
            url: cleanUrl,
            title: title || cleanUrl,
            source: withoutPromptTokens(str(ref?.source || "", 40)) || "网页",
            platform: platformOfSource(ref?.source),
            association: ref?.association || "unmatched",
            articleId: ref?.articleId || null,
            engines: [eng],
            firstIdx: idx
          });
        }
      });
    }
    const topRefs = [...mergedMap.values()]
      .sort((a, b) => b.engines.length - a.engines.length || a.firstIdx - b.firstIdx)
      .slice(0, 10);

    const winners = topRefs.map((item, i) => {
      const isMine = item.association === "confirmed" || item.association === "suspected";
      const cached = item.url ? (inspectedByUrl.get(item.url) || state.winnerUrlCache[item.url]) : null;
      const info = cached && (!isMine || cached.tags?.includes("你的文章 ✓")) ? cached : inspectWinnerPageHtml("", { title: item.title, isMine });
      return {
        rank: i + 1,
        url: item.url,
        title: item.title,
        source: item.source,
        platform: item.platform,
        mine: isMine,
        blocked: Boolean(info.blocked),
        hasTable: Boolean(info.hasTable),
        hasQuestionHeadings: Boolean(info.hasQuestionHeadings),
        hasNumbers: Boolean(info.hasNumbers),
        hasLocalProof: Boolean(info.hasLocalProof),
        hasFaq: Boolean(info.hasFaq),
        headings: Array.isArray(info.headings) ? info.headings : [],
        excerpt: info.excerpt || "",
        tags: seededOnly && !cached ? (isMine ? ["你的文章 ✓"] : ["待拆解正文"]) : (info.tags || []),
        opp: info.opp || "",
        gap: info.gap || "",
        engines: item.engines
      };
    });

    const total = winners.length;
    const traits = [
      { icon: "📊", label: "带对比表/算账数字", hits: winners.filter((w) => w.hasTable || w.hasNumbers).length, total },
      { icon: "❓", label: "用口语问句做小标题", hits: winners.filter((w) => w.hasQuestionHeadings).length, total },
      { icon: "🔧", label: "列具体机型/天数/参数", hits: winners.filter((w) => w.hasNumbers).length, total },
      { icon: "📍", label: "带本地现场/实操实证", hits: winners.filter((w) => w.hasLocalProof).length, total }
    ];

    const statsNow = computeStats(state, clock());
    const hasAnyRun = latestByEngine.size > 0;
    const strikes = [];
    for (const { id: engId } of ENGINES) {
      const run = latestByEngine.get(engId);
      if (run?.rank === "top") continue;
      if (!run && !hasAnyRun) continue;
      // Pick the publishable platform cited most by THIS engine on THIS question; fallback to engineAppetites.
      const qChCounts = new Map();
      for (const ref of run?.references || []) {
        const ch = channelOfSource(ref?.source);
        if (ch) qChCounts.set(ch, (qChCounts.get(ch) || 0) + 1);
      }
      const qTop = [...qChCounts.entries()].sort((a, b) => b[1] - a[1])[0];
      const appetite = statsNow.engineAppetites?.[engId];
      const platform = qTop ? qTop[0] : (appetite?.primaryPlatform || DEFAULT_ENGINE_APPETITE[engId]?.primaryPlatform || "toutiao");
      const platName = CHANNEL_DISPLAY_NAME[platform] || platform;
      const engName = ENGINES.find((item) => item.id === engId)?.name || engId;
      const rankStatus = run ? (run.rank || (run.mentioned ? "mention" : "none")) : "unasked";
      const why = rankStatus === "mention"
        ? `${engName}提到了你，但没排第 1 · ${qTop ? `它参考了 ${qTop[1]} 篇${platName}` : `它常参考${platName}`}`
        : rankStatus === "none"
          ? `${engName}没提到你 · ${qTop ? `它参考了 ${qTop[1]} 篇${platName}` : `它常参考${platName}`}`
          : `${engName}还没查 · 常参考${platName}`;
      const points = [
        PLATFORM_PERSONAS[platform]?.label || platName,
        traits[0].hits > 0 ? "补齐3列对比表" : "首段直答核心结论",
        traits[3].hits > 0 ? "穿插真机实拍无废话" : "加本地展厅实证细节"
      ];
      strikes.push({
        id: `strike_${qId}_${engId}`,
        targetEngine: engId,
        platform,
        rankStatus,
        why,
        points
      });
    }
    strikes.sort((a, b) => {
      const order = { none: 0, mention: 1, unasked: 2 };
      return (order[a.rankStatus] ?? 3) - (order[b.rankStatus] ?? 3);
    });

    return {
      questionId: qId,
      question: question.text,
      analyzedAt: stamp(),
      seededOnly,
      winners,
      traits,
      strikes
    };
  }

  // Citations matched again after a link became known, and the saved analyses of those questions with them. What was
  // read from the pages is kept: nothing is fetched.
  function rebuildAnalysis(question) {
    const held = state.winnerAnalyses[question.id];
    if (!held || !state.visibilityRuns.some((run) => run.questionId === question.id && run.status === "completed" && run.references?.length)) return;
    const read = held.seededOnly ? new Map() : new Map((held.winners || []).filter((row) => row.url).map((row) => [row.url, row]));
    state.winnerAnalyses[question.id] = { ...buildWinnerAnalysisFromRuns(question, read, Boolean(held.seededOnly)), analyzedAt: held.analyzedAt };
  }
  function relink() {
    const touched = relinkReferences(state);
    for (const question of state.questions) if (touched.has(question.id)) rebuildAnalysis(question);
    return touched.size > 0;
  }

  async function analyzeWinnerSourcesForQuestion(questionId, { force = false, shouldStop = () => false } = {}) {
    const question = need(state.questions, questionId, "没有找到这个问题。");
    const draft = buildWinnerAnalysisFromRuns(question, new Map(), false);
    const inspectedByUrl = new Map();
    const toFetch = draft.winners.filter((w) => {
      if (!w.url || w.mine) return false;
      if (!force && state.winnerUrlCache[w.url]) {
        inspectedByUrl.set(w.url, state.winnerUrlCache[w.url]);
        return false;
      }
      return true;
    });

    let cursor = 0;
    const workerCount = Math.min(3, toFetch.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < toFetch.length && !shouldStop()) {
        const item = toFetch[cursor++];
        const fetched = await fetchWinnerPage(item.url).catch(() => ({ ok: false, status: "blocked", html: "" }));
        const info = inspectWinnerPageHtml(fetched?.ok ? fetched.html : "", { title: item.title, isMine: item.mine });
        inspectedByUrl.set(item.url, info);
        state.winnerUrlCache[item.url] = info;
      }
    }));

    const cacheKeys = Object.keys(state.winnerUrlCache);
    if (cacheKeys.length > 120) {
      for (const oldKey of cacheKeys.slice(0, cacheKeys.length - 120)) {
        delete state.winnerUrlCache[oldKey];
      }
    }
    const finalAnalysis = buildWinnerAnalysisFromRuns(question, inspectedByUrl, false);
    state.winnerAnalyses[question.id] = finalAnalysis;
    return finalAnalysis;
  }

  async function writeTargetedStrike(p = {}) {
    requireBrand();
    const question = need(state.questions, p?.questionId, "没有找到这个问题。");
    const platform = PLATFORM_PERSONAS[p?.platform] ? p.platform : "toutiao";
    const targetEngine = str(p?.targetEngine, 24) || "doubao";
    let analysis = state.winnerAnalyses[question.id];
    if (!analysis || analysis.seededOnly) {
      analysis = await analyzeWinnerSourcesForQuestion(question.id, { shouldStop: () => closed || stopping });
    }
    const winnerBrief = {
      目标攻克大模型: ENGINES.find((item) => item.id === targetEngine)?.name || targetEngine,
      定向投放平台: CHANNEL_DISPLAY_NAME[platform] || platform,
      TOP赢家共性特征: (analysis?.traits || []).map((t) => `${t.label}(${t.hits}/${t.total})`),
      对手高分标题与小标题参考_严禁抄袭原句_要比它们答得更全更实在: (analysis?.winners || [])
        .filter((w) => !w.mine)
        .slice(0, 5)
        .map((w) => ({ 平台: w.source, 标题: w.title, 提取小标题: w.headings || [], 超车点: w.gap }))
    };
    const startedAt = clock();
    progress = { done: 0, total: 1, activeExpert: "planner", stage: "writing_articles", stageLabel: `正在为「${CHANNEL_DISPLAY_NAME[platform] || platform}」定向撰写反打稿…`, currentItem: question.text, startedAt };
    emit();
    let article;
    try {
      article = await writeFor(question, {
        targetPlatform: platform,
        platformPersona: PLATFORM_PERSONAS[platform],
        winnerBrief,
        onStage: (expertKey, detailText) => {
          if (progress) {
            progress.activeExpert = expertKey;
            progress.currentItem = detailText;
            emit();
          }
        }
      });
      if (article) {
        article.recommendedPlatform = platform;
        article.strikeTargetEngine = targetEngine;
      }
    } finally {
      progress = null;
    }
    return { articleId: article?.id || "", recommendedPlatform: platform, targetEngine };
  }

  // Each logged-in assistant is asked every chosen question in turn; an assistant whose account needs signing
  // in again or shows a check stops being asked this round, the others go on.
  function checkVisibility(p = {}) {
    if (busy) throw fail("GEO_BUSY", "上一件事还没做完，请稍等。");
    if (!state.brand.name) throw fail("GEO_BRAND_REQUIRED", "请先填好公司名称。");
    const askers = p.accountId ? [accountList().find((item) => item.id === p.accountId && engines.includes(item.platform) && item.status === "active")].filter(Boolean)
      : engines.map((engine) => accountList().find((item) => item.platform === engine && item.status === "active")).filter(Boolean);
    if (!askers.length) throw fail("GEO_ACCOUNT_REQUIRED", p.accountId ? "这个账号还没登录，请先扫码。" : "还没有登录可以查的 AI，先扫码登录豆包、千问、DeepSeek 或元宝。");
    pruneLastCheckSession();
    const isResume = p.resume === true && Boolean(state.lastCheckSession?.interrupted);
    const resumeQIds = isResume ? (state.lastCheckSession.questionIds || []) : null;
    const questions = Array.isArray(p.questionIds)
      ? state.questions.filter((item) => p.questionIds.includes(item.id))
      : (resumeQIds ? state.questions.filter((item) => resumeQIds.includes(item.id)) : state.questions);
    if (!questions.length) throw fail("GEO_QUESTION_REQUIRED", Array.isArray(p.questionIds) ? "请选择要查的问题。" : "还没有问题，先加几个客户会问的问题。");
    const seenAskers = new Set();
    const uniqueAskers = askers.filter((account) => {
      // Taking a round up again asks the assistants that round was for, not one signed in since.
      if (isResume && state.lastCheckSession.engines && !state.lastCheckSession.engines.includes(account.platform)) return false;
      if (seenAskers.has(account.id)) return false;
      seenAskers.add(account.id);
      return true;
    });
    const perEngine = Math.max(1, Math.floor(MAX_ASKS / Math.max(1, uniqueAskers.length)));
    const donePairs = new Set(isResume ? (state.lastCheckSession?.completedPairs || []) : []);
    // One round asks a limited number; what waited longest goes first, so the next round takes the rest of the list.
    const waiting = isResume ? questions.filter((q) => uniqueAskers.some((account) => !donePairs.has(`${q.id}|${account.platform}`))) : leastRecentlyAsked(questions, state.visibilityRuns);
    const chosen = waiting.slice(0, perEngine), left = waiting.length - chosen.length;
    const pairsByAccount = uniqueAskers.map((account) => ({
      account,
      todo: chosen.filter((q) => !donePairs.has(`${q.id}|${account.platform}`))
    }));
    const totalTodo = pairsByAccount.reduce((sum, x) => sum + x.todo.length, 0);
    if (!totalTodo) {
      // What is left belongs to assistants signed out by now: the round is kept until they are back.
      const waitingFor = isResume ? [...new Set(remainingPairs(state.lastCheckSession).map((pair) => pair.split("|")[1]))] : [];
      if (waitingFor.length) throw fail("GEO_ACCOUNT_REQUIRED", `${waitingFor.map((id) => ENGINES.find((item) => item.id === id)?.name || id).join("、")}需要重新扫码登录，登录后接着查。`);
      state.lastCheckSession = null;
      return;
    }
    if (!isResume) {
      state.lastCheckSession = {
        questionIds: chosen.map((q) => q.id),
        completedPairs: [],
        interrupted: false,
        totalPairs: chosen.length * uniqueAskers.length,
        engines: uniqueAskers.map((account) => account.platform),
        auto: p.auto === true,
        running: true,
        updatedAt: stamp()
      };
      if (state.track.ids.length && state.track.ids.every((id) => state.lastCheckSession.questionIds.includes(id))) state.track.weeklyAt = stamp();
    } else {
      const { cut, retries = 0 } = state.lastCheckSession;
      Object.assign(state.lastCheckSession, { interrupted: false, running: true, stopped: false, cut: false, retries: p.auto === true && !cut ? retries + 1 : retries, updatedAt: stamp() });
    }
    busy = "visibility"; progress = { done: donePairs.size, total: Math.max(donePairs.size + totalTodo, state.lastCheckSession.totalPairs || totalTodo), stageLabel: "正在检测四大 AI 曝光与引用来源…" }; stopping = false;
    emit();
    running = (async () => {
      const touchedQuestionIds = new Set();
      let hadErrorOrStop = false;
      try {
        await Promise.allSettled(pairsByAccount.map(async ({ account, todo }) => {
          if (closed || stopping || !todo.length) return;
          let release;
          try {
            release = accounts.lease(account.id);
            for (const question of todo) {
              if (closed || stopping) { hadErrorOrStop = true; break; }
              const run = { id: randomUUID(), questionId: question.id, question: question.text, engine: account.platform, accountId: account.id, status: "running", brandName: state.brand.name, startedAt: stamp(), finishedAt: "" };
              state.visibilityRuns.push(run); commit();
              try {
                const result = await adapter.ask({ engine: account.platform, profileDir: accounts.profileDir(account.id), question: question.text, shouldStop: () => closed || stopping });
                if (!str(result?.answer)) throw fail("GEO_ANSWER_EMPTY", "没有读到回答，可以再查一次。");
                Object.assign(run, { status: "completed", answer: str(result.answer, 20_000), ...classifyVisibility({ answer: result.answer, references: result.references, brand: state.brand, articles: state.articles, publications: state.publications }) });
                donePairs.add(`${question.id}|${account.platform}`);
                if (state.lastCheckSession) {
                  state.lastCheckSession.completedPairs = [...donePairs];
                  state.lastCheckSession.updatedAt = stamp();
                }
                touchedQuestionIds.add(question.id);
                succeed("geo_check");
              } catch (error) {
                hadErrorOrStop = true;
                if (error.code === "GEO_LOGIN_REQUIRED") accounts.markSignedOut?.(account.id);
                if (error?.code !== "GEO_STOPPED" && error?.code !== "SOCIAL_ACCOUNT_BUSY") {
                  report({ platform: account.platform, clickedAt: "" }, /^(GEO|SOCIAL)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_CHECK_FAILED", { step: "visibility_check" });
                }
                Object.assign(run, { status: "failed", code: str(error?.code, 60), reason: /^(GEO|SOCIAL)_/.test(String(error.code || "")) ? error.message : "这次没查成，可以再查一次。" });
                if (/LOGIN|VERIFY/.test(String(error.code))) { run.finishedAt = stamp(); progress.done = Math.min(progress.total, progress.done + 1); commit(); break; }
              }
              run.finishedAt = stamp(); progress.done = Math.min(progress.total, progress.done + 1); commit();
            }
          } catch (error) {
            hadErrorOrStop = true;
            if (error?.code !== "GEO_STOPPED" && error?.code !== "SOCIAL_ACCOUNT_BUSY") {
              report({ platform: account.platform, clickedAt: "" }, /^(GEO|SOCIAL)_/.test(String(error?.code || "")) ? String(error.code) : "GEO_CHECK_FAILED", { step: "visibility_check" });
            }
            state.visibilityRuns.push({ id: randomUUID(), question: todo[0].text, engine: account.platform, accountId: account.id, status: "failed", reason: /^(GEO|SOCIAL)_/.test(String(error.code || "")) ? error.message : "这次没查成，可以再查一次。", startedAt: stamp(), finishedAt: stamp() });
          } finally { release?.(); }
        }));

        // Automatically reverse-analyze TOP10 winner pages for every question that finished checking.
        if (touchedQuestionIds.size > 0 && !closed && !stopping) {
          progress = { done: progress.done, total: progress.total, stageLabel: "正在分析 AI 参考的文章…" };
          emit();
          for (const qId of touchedQuestionIds) {
            if (closed || stopping) break;
            if (state.questions.some((q) => q.id === qId)) {
              await analyzeWinnerSourcesForQuestion(qId, { shouldStop: () => closed || stopping }).catch(() => {});
            }
          }
        }
        if (state.lastCheckSession) {
          const session = state.lastCheckSession;
          session.interrupted = session.engines ? remainingPairs(session).length > 0 : stopping || closed || hadErrorOrStop || (isResume && left > 0);
          Object.assign(session, { running: false, cut: closed, stopped: stopping && !closed });
          state.lastCheckSession.updatedAt = stamp();
        }
      } finally {
        if (state.visibilityRuns.length > KEEP_RUNS) state.visibilityRuns = state.visibilityRuns.slice(-KEEP_RUNS);
        busy = ""; progress = null; commit(); setImmediate(() => { void pump(); tick(); });
      }
    })();
    return { checking: chosen.length, left };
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
    const afterSnap = await mediaService.scanFolder(dir, { protectedIds: protectedAssetIds(), onPrivacyBlocked: purgePrivacyBlockedSlots });
    if (p.append !== true && Array.isArray(afterSnap?.sources) && afterSnap.sources.length > 1) {
      const newestId = afterSnap.sources[0]?.id;
      const keepHistorical = historicalSlotAssetIds();
      for (const old of afterSnap.sources) {
        if (old?.id && old.id !== newestId) {
          mediaService.removeSource(old.id, { protectedIds: keepHistorical });
        }
      }
      pruneDetachedTopicVaultAssets();
    }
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
    mediaService.removeSource(str(p.id, 80), { protectedIds: historicalSlotAssetIds() });
    pruneDetachedTopicVaultAssets();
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

  function dropQuestions(ids) {
    archiveQuestions(state.questions.filter((item) => ids.has(item.id)));
    state.questions = state.questions.filter((item) => !ids.has(item.id));
    for (const id of ids) delete state.winnerAnalyses[id];
    if (Array.isArray(state.plannedQuestionIds)) state.plannedQuestionIds = state.plannedQuestionIds.filter((id) => !ids.has(id));
    pruneLastCheckSession();
  }
  // 固定题 stay: they are changed one at a time with 换题.
  function removeQuestions(p = {}) {
    const before = state.questions.length, core = new Set(state.track.ids), drop = (match) => dropQuestions(new Set(state.questions.filter((item) => !core.has(item.id) && match(item)).map((item) => item.id)));
    if (Array.isArray(p.ids)) {
      const ids = new Set(p.ids.map((x) => str(x, 80)).filter(Boolean));
      drop((item) => ids.has(item.id));
    } else if (p.mode === "unused") {
      const keep = new Set([
        ...state.articles.map((a) => a.questionId).filter(Boolean),
        ...state.visibilityRuns.filter((r) => r.mentioned === true || r.rank === "top").map((r) => r.questionId).filter(Boolean)
      ]);
      drop((item) => !keep.has(item.id));
    } else if (p.mode === "all") {
      drop(() => true);
    }
    return { removed: before - state.questions.length };
  }

  const quick = {
    "save-brand": saveBrand,
    "add-questions": (p) => addQuestions(p.text, { freshBatch: Boolean(p?.prioritize) }),
    "remove-question": (p) => {
      if (state.track.ids.includes(p.id)) throw fail("GEO_CORE_SET", "这是固定题，不能直接删。请在固定题库里点「换题」。");
      dropQuestions(new Set([p.id]));
    },
    "set-core-questions": setCoreQuestions,
    "swap-core-question": swapCoreQuestion,
    "set-auto-check": setAutoCheck,
    "dismiss-check-session": () => { if (busy !== "visibility") state.lastCheckSession = null; },
    "remove-questions": removeQuestions,
    "add-article": addArticle,
    "save-article": saveArticle,
    "rebind-article-media": rebindArticleMedia,
    "copy-wechat-article": copyWechatArticle,
    "remove-media-source": removeMediaSource,
    "delete-media-asset": deleteMediaAsset,
    "clear-topic-vault": clearTopicVault,
    "set-batch-topic-media-mode": setBatchTopicMediaMode,
    "remove-article": removeArticle,
    "remove-articles": removeArticles,
    "confirm-publish": confirmPublish,
    "publish-batch-matched": publishBatchMatched,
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
    "prepare-idea-align": { fn: prepareIdeaAlign, busyKind: "aligning" },
    "import-topic-media": { fn: importTopicMedia, busyKind: "media" },
    "rotate-media-asset": { fn: rotateMediaAsset, busyKind: "media" },
    "rewrite-article-section": { fn: rewriteArticleSection, busyKind: "writing" },
    "write-from-idea": { fn: writeFromIdea, busyKind: "writing" },
    "analyze-winner-sources": { fn: (p) => analyzeWinnerSourcesForQuestion(p?.questionId, { force: Boolean(p?.force), shouldStop: () => closed || stopping }), busyKind: "visibility" },
    "write-targeted-strike": { fn: writeTargetedStrike, busyKind: "writing" },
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
    if (action === "list-media-assets") {
      const data = typeof mediaService.listMediaAssets === "function"
        ? mediaService.listMediaAssets(payload || {})
        : { total: 0, photoTotal: 0, curatedCount: 0, offset: 0, limit: 48, folders: [], items: [] };
      return { __noState: true, result: data };
    }
    if (action === "set-curated-media") {
      return { __noState: true, result: setCuratedMedia(payload || {}) };
    }
    if (quick[action]) { const result = quick[action](payload); commit(); return { ...snapshot(), result }; }
    if (!slow[action]) throw fail("GEO_ACTION_INVALID", "不支持这个操作。");
    if (busy) throw fail("GEO_BUSY", "上一件事还没做完，请稍等。");
    busy = slow[action].busyKind; emit();
    let result;
    try { result = await slow[action].fn(payload); }
    finally { busy = ""; commit(); setImmediate(() => { void pump(); tick(); }); }
    return result !== undefined ? { ...snapshot(), result } : snapshot();
  }
  // Seed lightweight title-only winner analyses for existing completed runs that have cited sources (zero network at startup).
  let seededWinner = false;
  for (const q of state.questions) {
    if (state.winnerAnalyses[q.id]) continue;
    const hasRefs = state.visibilityRuns.some((r) => r.questionId === q.id && r.status === "completed" && Array.isArray(r.references) && r.references.length > 0);
    if (hasRefs) {
      state.winnerAnalyses[q.id] = buildWinnerAnalysisFromRuns(q, new Map(), true);
      seededWinner = true;
    }
  }
  // Records counted the old way are read again once, from what was saved (statistics fixed 2026-12-22).
  const recount = state.statsVersion !== 2 && state.visibilityRuns.length > 0;
  if (recount) {
    state.statsVersion = 2;
    recheckMentions(state);
    relinkReferences(state);
    for (const q of state.questions) rebuildAnalysis(q);
  }
  if (seededWinner || recount) save();
  // A week cut off mid-way never got its accounts and days: hand them out now, the same way a finished week does.
  if (state.plan?.status === "ready" && state.plan.items.some((item) => !item.due)) { assignPlan(); save(); }
  const timer = scheduleEveryMs > 0 ? setInterval(tick, scheduleEveryMs) : null;
  timer?.unref?.();
  const first = scheduleEveryMs > 0 ? setTimeout(tick, Math.min(15_000, scheduleEveryMs)) : null;
  first?.unref?.();
  return { dispatch, snapshot, tick, isBusy: () => Boolean(busy), emit, async dispose() { closed = true; stopping = true; clearInterval(timer); clearTimeout(first); adapter?.stop?.(); await running.catch(() => {}); await checking?.catch(() => {}); adapter?.dispose?.(); } };
}

module.exports = { createGeoWorkbench, classifyVisibility, computeStats, groupOf, AI_DAILY_LIMIT, PUBLISH_DAILY_LIMIT, WEEK_SIZE };
