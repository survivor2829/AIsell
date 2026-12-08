// Home-page numbers (主页 B1, user's choice 2026-10-29): this week = the last 7 days, compared with the 7 before.
// Every input is what an existing renderer API already returns; anything unreadable counts as nothing.
export type WeekCount = { now: number; before: number };
export type OverviewStats = {
  finished: WeekCount; leads: WeekCount; reached: WeekCount; details: WeekCount; published: WeekCount;
  publishedToday: number; platformsToday: number; materials: number | null; tutorials: number | null;
};
type Dated = Record<string, unknown>;

const DAY = 86_400_000;
const time = (value: unknown) => { const ms = Date.parse(String(value ?? "")); return Number.isFinite(ms) ? ms : NaN; };
const sameDay = (ms: number, now: number) => new Date(ms).toDateString() === new Date(now).toDateString();

// How many items fall in the last 7 days and in the 7 days before, by the first date field present.
export function weekCount(items: Dated[], fields: string[], now: number, weight: (item: Dated) => number = () => 1): WeekCount {
  const result = { now: 0, before: 0 };
  for (const item of items) {
    const ms = fields.map((field) => time(item[field])).find((value) => Number.isFinite(value));
    if (ms === undefined || ms > now) continue;
    if (ms > now - 7 * DAY) result.now += weight(item);
    else if (ms > now - 14 * DAY) result.before += weight(item);
  }
  return result;
}

// What WeChat tasks of one type have done, one entry per run: every completed run (runs, kept since
// 1.2.29; a task saved before that only has its latest completion) plus the run still under way —
// people reached count as soon as they are sent, not when the whole task ends (user 2026-11-19:
// 别人一直触达显示 0 个，实际已经发了很多). A run already in runs is not counted twice.
export function taskRuns(tasks: Dated[], type: string): Dated[] {
  return tasks.filter((task) => task.type === type).flatMap((task) => {
    const progress = task.progress as Dated | undefined;
    const runs: Dated[] = Array.isArray(task.runs) && task.runs.length
      ? (task.runs as Dated[]).map((run) => ({ completedAt: run.completedAt, done: run.verifiedSent, verifiedDays: run.verifiedDays, occurrence: run.occurrence }))
      : task.completedAt || task.lastCompletedDate
        ? [{ completedAt: task.completedAt ?? task.lastCompletedDate, done: task.sent_verified_count ?? progress?.verifiedSent, verifiedDays: progress?.verifiedDays }]
        : [];
    const legacy = !(Array.isArray(task.runs) && task.runs.length);
    const sameDay = (value: unknown) => typeof value === "string" && typeof task.occurrenceDate === "string" && value.slice(0, 10) === task.occurrenceDate;
    const recorded = task.status === "completed" || (legacy ? runs.length > 0 && (task.occurrenceDate === undefined || sameDay(task.lastCompletedDate) || sameDay(task.completedAt))
      : runs.some((run) => task.occurrenceDate !== undefined && run.occurrence === task.occurrenceDate));
    const latestRun = runs.find((run) => task.occurrenceDate !== undefined && run.occurrence === task.occurrenceDate);
    if (latestRun && runDone({ done: progress?.verifiedSent }) > runDone(latestRun)) {
      latestRun.done = progress?.verifiedSent;
      latestRun.verifiedDays = progress?.verifiedDays;
    }
    const live = !recorded && runDone({ done: progress?.verifiedSent }) > 0
      ? [{ completedAt: task.startedAt ?? task.updatedAt ?? task.occurrenceDate ?? task.createdAt, done: progress?.verifiedSent, verifiedDays: progress?.verifiedDays }] : [];
    // An older task's only entry is built from its current progress; while today's run is live it is that run.
    return legacy && live.length ? live : [...runs, ...live];
  });
}
export const runDone = (run: Dated) => { const done = Number(run.done); return Number.isFinite(done) && done > 0 ? done : 0; };

export function overviewStats(input: {
  finished?: Dated[]; acquisitionLeads?: Dated[]; mapLeads?: Dated[]; workflowTasks?: Dated[]; publishJobs?: Dated[]; detailSaves?: Dated[];
  materials?: number | null; tutorials?: number | null;
}, now = Date.now()): OverviewStats {
  const finished = weekCount((input.finished || []).filter((item) => item.available !== false), ["createdAt"], now);
  const keyword = weekCount(input.acquisitionLeads || [], ["createdAt"], now);
  const map = weekCount(input.mapLeads || [], ["collectedAt", "createdAt"], now);
  const reached = weekCount(taskRuns(input.workflowTasks || [], "touch"), ["completedAt"], now, runDone);
  const today = (input.publishJobs || []).filter((job) => job.status === "published" && sameDay(time(job.finishedAt ?? job.updatedAt), now));
  return {
    finished, leads: { now: keyword.now + map.now, before: keyword.before + map.before }, reached,
    // Detail images saved from 产品详情图 (one entry per saved image).
    details: weekCount(input.detailSaves || [], ["at"], now),
    published: weekCount((input.publishJobs || []).filter((job) => job.status === "published"), ["finishedAt", "updatedAt"], now),
    publishedToday: today.length, platformsToday: new Set(today.map((job) => job.platform)).size,
    materials: input.materials ?? null, tutorials: input.tutorials ?? null
  };
}

// "比上周多 N" only when this week is ahead; nothing to show otherwise.
export function gain(count: WeekCount): number { return Math.max(0, count.now - count.before); }

// What the AI employees did today, and on each of the last 7 days (home page 2026-12-01; expanded 2026-12-08):
// all 5 concrete output types (videos finished, detail images saved, WeChat contacts reached, posts published, leads found).
export type ActivityKey = "finished" | "details" | "reached" | "published" | "leads";
export type DayCounts = { finished: number; details: number; reached: number; published: number; leads: number };
export type TodayItem = { key: ActivityKey; value: number };
export type WeekSummaryItem = { key: ActivityKey; value: number; gain: number };
export type WeeklyReport = { activeDays: number; items: WeekSummaryItem[] };

export const ACTIVITY_ORDER: readonly ActivityKey[] = ["finished", "details", "reached", "published", "leads"];

export function dailyActivity(input: Parameters<typeof overviewStats>[0], now = Date.now()): DayCounts[] {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const days: DayCounts[] = Array.from({ length: 7 }, () => ({ finished: 0, details: 0, reached: 0, published: 0, leads: 0 }));
  const boundaries = days.map((_, index) => {
    const date = new Date(start);
    date.setDate(start.getDate() - 6 + index);
    return date.getTime();
  });
  const slot = (ms: number) => Number.isFinite(ms) && ms <= now ? boundaries.filter(boundary => ms >= boundary).length - 1 : -1;
  const add = (key: keyof DayCounts, ms: number, amount = 1) => { const index = slot(ms); if (index >= 0 && index < 7) days[index][key] += amount; };
  for (const item of input.finished || []) if (item.available !== false) add("finished", time(item.createdAt));
  for (const item of input.detailSaves || []) add("details", time(item.at));
  for (const run of taskRuns(input.workflowTasks || [], "touch")) {
    let dated = 0;
    for (const [day, count] of Object.entries(run.verifiedDays || {})) {
      const receiptDay = time(day + "T00:00:00");
      if (!Number.isFinite(receiptDay) || !Number.isSafeInteger(count) || count <= 0) continue;
      dated += count;
      add("reached", receiptDay, count);
    }
    add("reached", time(run.completedAt), Math.max(0, runDone(run) - dated));
  }
  for (const job of input.publishJobs || []) if (job.status === "published") add("published", time(job.finishedAt ?? job.updatedAt));
  // The same dates as the weekly numbers: keyword leads by when they were found, map leads by when they were collected.
  for (const item of input.acquisitionLeads || []) add("leads", time(item.createdAt));
  for (const item of input.mapLeads || []) add("leads", time(item.collectedAt ?? item.createdAt));
  return days;
}

export function todayActiveCount(day: DayCounts | undefined): number {
  if (!day) return 0;
  return ACTIVITY_ORDER.filter((key) => (day[key] || 0) > 0).length;
}

export function todayHighlights(day: DayCounts | undefined, limit = 3): TodayItem[] {
  if (!day) return [];
  return ACTIVITY_ORDER
    .map((key) => ({ key, value: Number(day[key] || 0) }))
    .filter((item) => item.value > 0)
    .sort((a, b) => (b.value - a.value) || (ACTIVITY_ORDER.indexOf(a.key) - ACTIVITY_ORDER.indexOf(b.key)))
    .slice(0, limit);
}

export function weeklyReport(stats: OverviewStats | undefined, days: DayCounts[] | null, limit = 4): WeeklyReport {
  const activeDays = (days || []).filter((d) => ACTIVITY_ORDER.some((k) => (d[k] || 0) > 0)).length;
  if (!stats) return { activeDays, items: [] };
  const items = ACTIVITY_ORDER
    .map((key) => {
      const wc = stats[key];
      return { key, value: wc.now, gain: gain(wc) };
    })
    .filter((item) => item.value > 0)
    .sort((a, b) => (b.value - a.value) || (ACTIVITY_ORDER.indexOf(a.key) - ACTIVITY_ORDER.indexOf(b.key)))
    .slice(0, limit);
  return { activeDays, items };
}
