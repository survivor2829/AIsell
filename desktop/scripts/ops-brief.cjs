"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { cloudConfig } = require("../src/main/cloud-config.cjs");
const { createTransport } = require("../src/main/cloud-transport.cjs");
const { verifyComponentManifest } = require("../src/shared/component-contract.cjs");

const repoRoot = path.resolve(__dirname, "../..");
const desktopDir = path.resolve(__dirname, "..");

const MODULE_GROUPS = [
  "微信拓客",
  "GEO精准获客",
  "线索/场景视频",
  "产品详情图",
  "账号矩阵",
  "更新与底座",
  "其他"
];

function classifyModule(moduleName = "", code = "", event = "") {
  const mod = String(moduleName || "").toLowerCase();
  const c = String(code || "").toLowerCase();
  const ev = String(event || "").toLowerCase();
  if (/^(active_touch|wechat_adapter|wechat_workflow|auto_reply|moments|contact_sync|line_ocr)/u.test(mod)
    || /^(touch_|search_|wechat_|moments_|confirm_dialog|profile_wechat|chat_title|message_bubble|atomic_draft|atomic_conversation|line_ocr_)/u.test(c)) {
    return "微信拓客";
  }
  if (/^(geo|geo_publish|map_acquisition|keyword_acquisition)/u.test(mod) || /^(geo_|map_)/u.test(c)) {
    return "GEO精准获客";
  }
  if (/^(content_engine|product_video|story_video|real_shoot|digital_human|viral|narration)/u.test(mod)
    || /^(auto_mix_|cover_download|content_engine|product_video_)/u.test(c)) {
    return "线索/场景视频";
  }
  if (/^(product_detail|product_detail_download|ai_refine)/u.test(mod) || /^(ai_refine|product_detail|screen_generation|paidresult|apimart)/iu.test(c)) {
    return "产品详情图";
  }
  if (/^(social_|phone_matrix|business_workbench)/u.test(mod) || /^nurture_/u.test(c)) {
    return "账号矩阵";
  }
  if (/^(maintenance|update|startup|app|renderer|bootstrap|license|deepseek|provider_gateway|diagnostics|checkup)/u.test(mod)
    || /^(update|main_thread_lag|app_version_downgraded|shortcut_|ai_balance|checkup_|wechat_db_worker)/u.test(c)
    || /^update\./u.test(ev)) {
    return "更新与底座";
  }
  return "其他";
}

function parseArgs(argv) {
  let days = 14;
  let json = false;
  let skipRemote = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--days") {
      days = Math.max(1, Math.min(90, Number(argv[++i]) || 14));
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--local-only") {
      skipRemote = true;
    } else {
      throw new Error(`Unknown ops:brief option: ${arg}`);
    }
  }
  return { days, json, skipRemote };
}

function formatAge(unixSeconds, nowSec = Math.floor(Date.now() / 1000)) {
  const ts = Number(unixSeconds);
  if (!Number.isFinite(ts) || ts <= 0) return "未知";
  const diff = Math.max(0, nowSec - ts);
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return `${Math.floor(diff / 86400)}天前`;
}

function collectGitState() {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8"));
  const runGit = (args) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", windowsHide: true });
  const branch = runGit(["branch", "--show-current"]).stdout?.trim() || "unknown";
  const head = runGit(["rev-parse", "--short", "HEAD"]).stdout?.trim() || "";
  const dirty = runGit(["status", "--porcelain"]).stdout?.split(/\r?\n/u).filter(Boolean) || [];
  const commits = runGit(["log", "-n", "5", "--format=%h %ad %s", "--date=short"]).stdout?.split(/\r?\n/u).filter(Boolean) || [];
  const stashes = runGit(["stash", "list"]).stdout?.split(/\r?\n/u).filter(Boolean) || [];
  return {
    localVersion: pkg.version,
    branch,
    head,
    dirtyCount: dirty.length,
    commits,
    stashes
  };
}

async function fetchChannelHead(channel, localVersion) {
  const config = cloudConfig({ developmentEdition: true, channel });
  if (!config.enabled) return { channel, enabled: false };
  const transport = createTransport(config);
  try {
    const env = await transport.request(`/v2/releases/${channel}/latest`, {
      headers: {
        "X-Xiaoxi-Update-Protocol": "5",
        "X-Xiaoxi-Version": localVersion,
        "X-Xiaoxi-Bridge-Update": "1"
      }
    });
    if (!env || env.empty === true) {
      return { channel, enabled: true, empty: true };
    }
    const manifest = verifyComponentManifest(env, config);
    return {
      channel,
      enabled: true,
      empty: false,
      version: manifest.version,
      urgency: manifest.urgency || "normal",
      sequence: manifest.sequence,
      publishedAt: manifest.publishedAt || ""
    };
  } catch (error) {
    return { channel, enabled: true, error: String(error?.code || error?.message || error) };
  } finally {
    transport.close();
  }
}

function fetchServerTelemetry(days) {
  const sshKey = path.join(os.homedir(), ".ssh", "ai-release-server_ed25519");
  const testConfig = cloudConfig({ developmentEdition: true, channel: "test" });
  const host = `ubuntu@${new URL(testConfig.origin).hostname}`;
  const sshExe = path.join(process.env.WINDIR || "C:/Windows", "System32", "OpenSSH", "ssh.exe");
  const script = `
import json, sqlite3, time, urllib.request
now = int(time.time())
cutoff = now - ${days} * 86400
day_cutoff = now - 86400
db = sqlite3.connect("file:/var/lib/ai-maintenance/reports.sqlite3?mode=ro", uri=True)
reports_err = db.execute(
    "SELECT module, code, COUNT(*), COUNT(DISTINCT install_id), MAX(received), MAX(version) "
    "FROM reports WHERE received >= ? AND level IN ('error', 'fatal', 'warn') "
    "GROUP BY module, code ORDER BY COUNT(*) DESC LIMIT 500",
    (cutoff,)
).fetchall()
capsules = db.execute(
    "SELECT module, code, COUNT(*), SUM(occurrences), COUNT(DISTINCT install_id), MAX(updated), GROUP_CONCAT(DISTINCT version) "
    "FROM capsules WHERE updated >= ? GROUP BY module, code ORDER BY SUM(occurrences) DESC LIMIT 500",
    (cutoff,)
).fetchall()
lags = db.execute(
    "SELECT received, version, code, body FROM reports "
    "WHERE received >= ? AND code IN ('main_thread_lag', 'update_download_retry_limit', 'app_version_downgraded_unexpected', 'app_version_downgraded_rollback') "
    "ORDER BY received DESC LIMIT 20",
    (cutoff,)
).fetchall()
versions_24h = db.execute(
    "SELECT version, COUNT(DISTINCT install_id), COUNT(*) FROM reports WHERE received >= ? GROUP BY version ORDER BY COUNT(DISTINCT install_id) DESC, version DESC LIMIT 12",
    (day_cutoff,)
).fetchall()
fb_items = []
fb_total = 0
fb_offset = 0
while True:
    fb = json.loads(urllib.request.urlopen(f"http://127.0.0.1:8081/api/feedback?offset={fb_offset}", timeout=5).read())
    if fb_offset == 0:
        fb_total = fb.get("total", 0)
    batch = fb.get("items", [])
    if not batch:
        break
    for row in batch:
        client = row.get("client") or {}
        fb_items.append({
            "id": row.get("id", ""),
            "status": row.get("status", ""),
            "category": row.get("category", ""),
            "nickname": row.get("nickname", ""),
            "version": client.get("version", ""),
            "receivedAt": row.get("receivedAt", 0),
            "text": str(row.get("text", "")).replace("\\n", " ").strip()[:80],
            "hasReply": bool(str(row.get("officialReply", "")).strip())
        })
    fb_offset += len(batch)
    if len(fb_items) >= fb_total or fb_offset >= 500:
        break
print(json.dumps({
    "nowSec": now,
    "days": ${days},
    "reportsErr": [{"module": r[0], "code": r[1], "count": r[2], "installs": r[3], "lastSeen": r[4], "version": r[5]} for r in reports_err],
    "capsules": [{"module": c[0], "code": c[1], "capsules": c[2], "occurrences": c[3], "installs": c[4], "lastSeen": c[5], "versions": c[6]} for c in capsules],
    "watchdogAndUpdateAlerts": [{"ts": l[0], "version": l[1], "code": l[2], "body": l[3]} for l in lags],
    "versions24h": [{"version": v[0], "installs": v[1], "events": v[2]} for v in versions_24h],
    "feedbackTotal": fb_total or len(fb_items),
    "feedbackItems": fb_items
}, ensure_ascii=False))
`;
  const result = spawnSync(
    sshExe,
    ["-i", sshKey, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", host, "sudo -n -u ai-maintenance python3 -"],
    { input: script, encoding: "utf8", windowsHide: true, timeout: 25000 }
  );
  if (result.status !== 0) {
    return { error: String(result.stderr || result.stdout || `ssh exited ${result.status}`).trim() };
  }
  return JSON.parse(result.stdout);
}

function aggregateByModule(server) {
  const byGroup = Object.fromEntries(MODULE_GROUPS.map((g) => [g, {
    group: g,
    capsules: 0,
    occurrences: 0,
    reportFaults: 0,
    topCodes: []
  }]));
  if (!server || server.error) return byGroup;

  const codeTracker = new Map();
  const track = (group, code, weight, versions) => {
    const key = `${group}|${code}`;
    const prev = codeTracker.get(key) || { group, code, weight: 0, versions: "" };
    prev.weight += weight;
    if (versions) prev.versions = versions;
    codeTracker.set(key, prev);
  };

  for (const c of server.capsules || []) {
    const group = classifyModule(c.module, c.code, "");
    byGroup[group].capsules += Number(c.capsules || 0);
    byGroup[group].occurrences += Number(c.occurrences || 0);
    track(group, c.code, Number(c.occurrences || 0), c.versions);
  }
  for (const r of server.reportsErr || []) {
    const group = classifyModule(r.module, r.code, "");
    byGroup[group].reportFaults += Number(r.count || 0);
    track(group, r.code, Number(r.count || 0), r.version);
  }
  for (const entry of codeTracker.values()) {
    byGroup[entry.group].topCodes.push(entry);
  }
  for (const g of Object.values(byGroup)) {
    g.topCodes.sort((a, b) => b.weight - a.weight);
    g.topCodes = g.topCodes.slice(0, 3);
  }
  return byGroup;
}

function buildRecommendations(snapshot) {
  const actions = [];
  const server = snapshot.server || {};
  const alerts = server.watchdogAndUpdateAlerts || [];
  const severeLags = alerts.filter((a) => a.code === "main_thread_lag");
  if (severeLags.length > 0) {
    actions.push(`[P0 卡顿告警] 近 ${snapshot.days} 天监测到 ${severeLags.length} 次主线程卡顿 (main_thread_lag)，优先排查并考虑 --critical 热修。`);
  }
  const rollbackAlerts = alerts.filter((a) => String(a.code || "").startsWith("app_version_downgraded"));
  if (rollbackAlerts.length > 0) {
    actions.push(`[P0 回滚告警] 近 ${snapshot.days} 天发生 ${rollbackAlerts.length} 次更新启动失败自动回滚，暂缓晋升新包到 test！`);
  }
  const openFeedback = (server.feedbackItems || []).filter((f) => ["new", "open", "pending", "in_progress"].includes(f.status));
  if (openFeedback.length > 0) {
    actions.push(`[P1 客户吐槽] 有 ${openFeedback.length} 条吐槽待回复/待闭环（最新来自 ${openFeedback[0].nickname || "匿名客户"}）。`);
  }
  if (snapshot.channels?.beta?.empty) {
    actions.push("[发布建议] beta 内测环目前为空，后续开发完新功能先推 `npm.cmd --prefix desktop run release:sop -- --channel beta`，让种子机器跑稳再一键 `release:promote`。");
  }
  if ((snapshot.git?.stashes || []).length > 0) {
    actions.push(`[工作区提醒] git stash 中有 ${snapshot.git.stashes.length} 条暂存记录（如 UI 第 ① 步配色），轮到打磨 UI 时再 pop 进 beta 验证。`);
  }
  if (!actions.length) {
    actions.push("线上无 P0 卡顿或回滚告警，可安心聚焦主攻模块，按每周固定窗口推公网列车。");
  }
  return actions;
}

function formatOpsBrief(snapshot) {
  const lines = [];
  const { git, channels, server, days } = snapshot;
  const nowSec = server?.nowSec || Math.floor(Date.now() / 1000);
  const fmtChannel = (c) => {
    if (!c) return "未查询";
    if (c.error) return `查询失败 (${c.error})`;
    if (c.empty) return "暂无发布（空）";
    return `${c.version} [urgency=${c.urgency || "normal"}] (${c.publishedAt || "unknown"})`;
  };

  lines.push("================================================================");
  lines.push(`小玺单兵 60 秒晨报 · 近 ${days} 天实况 (${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC)`);
  lines.push("================================================================");

  lines.push("\n[1] 双环发布列车与本地仓库");
  lines.push(`  本地版本: v${git.localVersion} | 分支: ${git.branch}@${git.head} | 未提交: ${git.dirtyCount} | 暂存(stash): ${git.stashes.length}`);
  lines.push(`  beta (内测预览): ${fmtChannel(channels.beta)}`);
  lines.push(`  test (客户稳态): ${fmtChannel(channels.test)}`);
  if (git.commits?.length) {
    lines.push("  最近提交:");
    for (const c of git.commits.slice(0, 3)) lines.push(`    - ${c}`);
  }

  if (server?.error) {
    lines.push(`\n[!] 更新服务器数据获取失败: ${server.error}`);
  } else {
    if ((server.versions24h || []).length) {
      const dist = server.versions24h.map((v) => `${v.version}(${v.installs}台)`).join(", ");
      lines.push(`  近24h活跃版本分布: ${dist}`);
    }

    lines.push(`\n[2] 吐槽中心待办 (全量 ${server.feedbackTotal || 0} 条)`);
    const pendingFb = (server.feedbackItems || []).filter((f) => ["new", "open", "pending", "in_progress"].includes(f.status));
    lines.push(`  待回复/未结单: ${pendingFb.length} 条`);
    for (const item of pendingFb.slice(0, 4)) {
      lines.push(`    - [${item.status}] ${item.nickname || "匿名"} (${item.version || "?"} · ${formatAge(item.receivedAt, nowSec)}): ${item.text}`);
    }

    lines.push(`\n[3] 7 大板块近 ${days} 天线上健康度（胶囊次数 / 错误日志数）`);
    const modules = aggregateByModule(server);
    for (const name of MODULE_GROUPS) {
      const m = modules[name];
      if (!m.capsules && !m.reportFaults && name === "其他") continue;
      const top = m.topCodes.map((t) => `${t.code}(${t.weight})`).join(", ") || "无异常";
      lines.push(`  - ${name.padEnd(8, " ")} | 胶囊 ${String(m.capsules).padStart(3)} 次 (累发 ${String(m.occurrences).padStart(4)}) | 报错 ${String(m.reportFaults).padStart(3)} | Top: ${top}`);
    }

    const alerts = server.watchdogAndUpdateAlerts || [];
    lines.push(`\n[4] 主线程卡顿与更新稳定性告警 (近 ${days} 天): ${alerts.length} 条`);
    for (const a of alerts.slice(0, 5)) {
      lines.push(`    - ${a.code} | v${a.version} | ${formatAge(a.ts, nowSec)}`);
    }
  }

  lines.push("\n[5] 今日单兵行动建议");
  for (const action of buildRecommendations(snapshot)) {
    lines.push(`  * ${action}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function runBrief(opts = {}) {
  const git = collectGitState();
  const [beta, test] = opts.skipRemote
    ? [{ channel: "beta", skipped: true }, { channel: "test", skipped: true }]
    : await Promise.all([
        fetchChannelHead("beta", git.localVersion),
        fetchChannelHead("test", git.localVersion)
      ]);
  const server = opts.skipRemote ? { skipped: true } : fetchServerTelemetry(opts.days || 14);
  return {
    days: opts.days || 14,
    git,
    channels: { beta, test },
    server
  };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  runBrief(opts)
    .then((snapshot) => {
      if (opts.json) console.log(JSON.stringify(snapshot, null, 2));
      else console.log(formatOpsBrief(snapshot));
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

module.exports = { classifyModule, aggregateByModule, buildRecommendations, formatOpsBrief, parseArgs, MODULE_GROUPS };
