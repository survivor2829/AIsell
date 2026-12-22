// 固定题库: up to ten questions asked again and again in the same words, so the numbers can be compared. When to ask, what
// changed since an article went out, and what the page shows. No network, no disk: everything comes from the records.
const { ENGINES, questionKey, computeStats } = require("./geo-workbench-visibility.cjs");
const DAY = 86_400_000, CORE_LIMIT = 10, ARCHIVE_LIMIT = 300;
// Every seven days the whole list; three days after an article goes out, its own question. Daytime only.
const WEEK = 7 * DAY, FOLLOW_AFTER = 3 * DAY, FOLLOW_UNTIL = 14 * DAY, AUTO_HOURS = [9, 21];
// A round that broke off is taken up again: at once when the software was closed, otherwise twice, an hour apart.
const RETRY_GAP = 3_600_000, RETRIES = 2, RETRY_FOR = 3 * DAY;
const time = (iso) => Date.parse(iso || "") || 0;
const ranAt = (run) => time(run.finishedAt || run.startedAt);
const sentAt = (item) => time(item.clickedAt || item.finishedAt);

function normalizeTrack(raw) {
  const held = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return { ids: Array.isArray(held.ids) ? held.ids.slice(0, CORE_LIMIT) : [], auto: held.auto === true, autoSince: held.autoSince || "", weeklyAt: held.weeklyAt || "",
    followed: held.followed && typeof held.followed === "object" && !Array.isArray(held.followed) ? held.followed : {}, archive: Array.isArray(held.archive) ? held.archive : [] };
}
// Articles out for three days whose question has not been asked since then. Only those that came due after 自动复查 was
// turned on: turning it on does not set off a round for every old article.
function followUps(state) {
  const rows = [];
  for (const article of state.articles) {
    if (state.track.followed[article.id] || !state.questions.some((question) => question.id === article.questionId)) continue;
    const sent = state.publications.filter((item) => item.articleId === article.id && item.status === "public").map(sentAt).filter(Boolean);
    if (!sent.length) continue;
    const dueAt = Math.min(...sent) + FOLLOW_AFTER;
    if (dueAt < time(state.track.autoSince)) continue;
    if (state.visibilityRuns.some((run) => run.questionId === article.questionId && run.status === "completed" && ranAt(run) >= dueAt)) continue;
    rows.push({ articleId: article.id, questionId: article.questionId, dueAt });
  }
  return rows;
}
const weeklyDue = (state, now) => time(state.track.weeklyAt) ? time(state.track.weeklyAt) + WEEK : now;
function remainingPairs(session, engines = session?.engines || []) {
  const done = new Set(session?.completedPairs || []);
  return (session?.questionIds || []).flatMap((id) => engines.map((engine) => `${id}|${engine}`)).filter((pair) => !done.has(pair));
}
// What 自动复查 should do now, or null.
function autoStep(state, now, activeEngines) {
  const { track, lastCheckSession: session } = state, hour = new Date(now).getHours();
  if (!track.auto || !activeEngines.length || hour < AUTO_HOURS[0] || hour >= AUTO_HOURS[1]) return null;
  if (session?.auto && session.interrupted && !session.stopped && now - time(session.updatedAt) < RETRY_FOR
    && (session.cut || ((session.retries || 0) < RETRIES && now - time(session.updatedAt) >= RETRY_GAP))
    && remainingPairs(session).some((pair) => activeEngines.includes(pair.split("|")[1]))) return { resume: true };
  const due = followUps(state).filter((row) => row.dueAt <= now && now - row.dueAt < FOLLOW_UNTIL);
  if (track.ids.length && weeklyDue(state, now) <= now) return { questionIds: track.ids, articleIds: due.filter((row) => track.ids.includes(row.questionId)).map((row) => row.articleId) };
  const questionIds = [...new Set(due.map((row) => row.questionId))].slice(0, CORE_LIMIT);
  return questionIds.length ? { questionIds, articleIds: due.filter((row) => questionIds.includes(row.questionId)).map((row) => row.articleId) } : null;
}
function nextAuto(state, now) {
  if (!state.track.auto) return "";
  const times = followUps(state).map((row) => row.dueAt).filter((at) => now - at < FOLLOW_UNTIL);
  if (state.track.ids.length) times.push(weeklyDue(state, now));
  return times.length ? new Date(Math.max(now, Math.min(...times))).toISOString() : "";
}
const rankOf = (run) => run ? run.rank || (run.mentioned ? "mention" : "none") : "";
const latest = (runs) => runs.reduce((held, run) => !held || ranAt(held) <= ranAt(run) ? run : held, null);
// Each published article: which assistants cited it and since when, and its question's result before and after it went
// out. Kept apart: a citation is this article's doing, a mention may have other reasons.
function articleEffects(state, limit = 30) {
  const sent = new Map();
  for (const item of state.publications) if (item.status === "public" && sentAt(item)) {
    const row = sent.get(item.articleId) || { articleId: item.articleId, title: item.title, platforms: [], at: sentAt(item) };
    if (!row.platforms.includes(item.platform)) row.platforms.push(item.platform);
    row.at = Math.min(row.at, sentAt(item));
    sent.set(item.articleId, row);
  }
  const done = state.visibilityRuns.filter((run) => run.status === "completed");
  return [...sent.values()].sort((a, b) => b.at - a.at).slice(0, limit).map((row) => {
    const article = state.articles.find((item) => item.id === row.articleId), key = article ? questionKey(article.question) : "";
    const cited = ENGINES.flatMap(({ id }) => {
      const runs = done.filter((run) => (run.engine || "doubao") === id && (run.references || []).some((ref) => ref.association === "confirmed" && ref.articleId === row.articleId));
      return runs.length ? [{ engine: id, at: new Date(Math.min(...runs.map(ranAt))).toISOString(), question: latest(runs).question }] : [];
    });
    const asked = key ? done.filter((run) => questionKey(run.question) === key) : [];
    const results = ENGINES.map(({ id }) => { const runs = asked.filter((run) => (run.engine || "doubao") === id); return { engine: id, before: rankOf(latest(runs.filter((run) => ranAt(run) <= row.at))), after: rankOf(latest(runs.filter((run) => ranAt(run) > row.at))) }; });
    return { articleId: article ? article.id : "", title: article?.title || row.title, platforms: row.platforms, publishedAt: new Date(row.at).toISOString(), question: article?.question || "", cited, results };
  });
}
function trackView(state, now) {
  const core = state.track.ids.map((id) => state.questions.find((question) => question.id === id)).filter(Boolean), keys = new Set(core.map((question) => questionKey(question.text)));
  const runs = state.visibilityRuns.filter((run) => keys.has(questionKey(run.question)) || state.track.ids.includes(run.questionId));
  const stats = computeStats({ questions: core, visibilityRuns: runs, inquiries: [] }, now);
  const rows = core.map((question) => ({ id: question.id, text: question.text, cells: ENGINES.map(({ id }, index) => {
    const own = runs.filter((run) => (run.engine || "doubao") === id && (run.questionId === question.id || questionKey(run.question) === questionKey(question.text)) && ["completed", "failed"].includes(run.status) && run.code !== "GEO_STOPPED"), last = latest(own), read = latest(own.filter((run) => run.status === "completed"));
    return { engine: id, rank: stats.questions[question.id][index], at: last ? last.finishedAt || last.startedAt : "", unread: last?.status === "failed", reason: last?.status === "failed" ? last.reason || "" : "", runId: read?.id || "" };
  }) }));
  const ranks = rows.flatMap((row) => row.cells.map((cell) => cell.rank)).filter(Boolean);
  return { limit: CORE_LIMIT, auto: state.track.auto, nextAt: nextAuto(state, now), weeklyAt: state.track.weeklyAt, rows, known: ranks.length, mentioned: ranks.filter((rank) => rank !== "none").length, top: ranks.filter((rank) => rank === "top").length,
    trend: stats.trend, trendPairs: stats.trendPairs, effects: articleEffects(state),
    archive: [...state.track.archive].reverse().map((item) => ({ ...item, checks: state.visibilityRuns.filter((run) => run.status === "completed" && run.questionId === item.id).length })) };
}

module.exports = { CORE_LIMIT, ARCHIVE_LIMIT, normalizeTrack, autoStep, remainingPairs, trackView, articleEffects };
