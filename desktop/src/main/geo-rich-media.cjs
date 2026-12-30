"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const https = require("node:https");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { promptRef, withoutPromptTokens } = require("../shared/prompt-ref.cjs");
const { withBillingFeature } = require("./provider-gateway-client.cjs");
const { remoteUrl, safeLookup } = require("./digital-human-provider.cjs");

const fail = (code, message) => Object.assign(new Error(message), { code });
const str = (value, max = 50_000) => String(value ?? "").trim().slice(0, max);
const sha = (value) => createHash("sha256").update(String(value)).digest("hex");

// Privacy boundary: folders or files with payment receipts, contracts, IDs or accounting records are never indexed.
const SENSITIVE_NAME = /付款|转账|收款|账单|报销|财务|发票|税号|身份证|护照|银行卡|合同|协议|报价单|隐私|密码|密钥|工资|薪资|薪酬|通讯录|花名册|名单|电话本|手机号|openid|md5|sha256|#recycle|\$recycle\.bin/iu;
// Noisy chat-sync or decorative folders are deprioritized and excluded from auto article photo pools when clean media exists.
const NOISY_BUCKET_NAME = /协同群|微信群|群聊|截图|好评|表情|图标|logo|二维码|片头|名牌|铭牌|成片|成品|混剪|剪辑版|字幕版|封面|海报|易拉宝|签到墙|签到处/iu;
// Non-business dining/music/personal photo folders are excluded from article photo pools.
const IRRELEVANT_MEDIA_NAME = /吃饭|聚餐|饭局|酒桌|开拍音乐库|音乐库|伴奏|音效|全家福|个人专辑|连衣裙|穿搭|合照|大合影|按服装分类|按衣服分类/iu;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/iu;
const VIDEO_EXT = /\.(mp4|mov|m4v)$/iu;
const NOTE_EXT = /\.(txt|md|docx)$/iu;
const MIN_IMAGE_BYTES = 20 * 1024;
const MIN_VIDEO_FRAME_BYTES = 14 * 1024;
const MAX_NOTE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_XML_BYTES = 3 * 1024 * 1024;
const MAX_SCAN_DEPTH = 8;
const MAX_VISITED_DIRS = 6000;
const MAX_LSTAT_CALLS = 150000;
const MAX_SCAN_DURATION_MS = 180_000;
const MAX_PER_SOURCE = 1500;
const MAX_TOTAL_ASSETS = 3000;
const MAX_PER_LEAF_DIR = 12;
const MAX_SNAPSHOT_ASSETS = 300;
const MAX_MEDIA_SLOTS = 8;
const MAX_AI_DOWNLOAD_BYTES = 15 * 1024 * 1024;
const VISION_MODEL = "doubao-seed-2-1-pro-260628";
const VISION_BATCH_SIZE = 4;
const CURRENT_VISION_AUDIT_VERSION = 4;
const VISION_CATEGORIES = new Set(["showroom", "classroom", "handson", "signing", "product", "site_operation", "other"]);
const CATEGORY_LABELS = {
  showroom: "真机展厅",
  classroom: "课堂授课",
  handson: "实操互动",
  signing: "合作背书",
  product: "设备细节",
  site_operation: "现场作业",
  other: "实拍画面"
};

const INTENT_FRAMEWORKS = {
  选购: "选型横评骨架：首段直接给出选型判断标准 -> 常见踩坑原因 -> 多路径/多方案横向对比（配合对比表与选型决策图） -> 实地试机或实操核验重点 -> 适用人群结论与 FAQ",
  价格: "算账回本骨架：首段直接给出投入构成与轻资产原则 -> 传统一次性压货与租售运维账目拆解（配合结构图表与成本对比表） -> 高性价比切入步骤 -> 风险边界与 FAQ",
  本地: "本地实证骨架：首段直接说明本地实训/服务配置与可核验规模 -> 现场实拍设备与带教体系拆解（配合模块架构图） -> 真实转型或落地案例复盘 -> 考察参训流程与 FAQ",
  售后: "运维保障骨架：首段直接给出排障与持续运维核心机制 -> 交付后四大高频运维环节拆解（配合标准流程图） -> 自建团队与厂家协同分工表 -> 常见故障预防 FAQ",
  大词: "权威综述骨架：首段给出行业客观评估维度 -> 不同业务模式的优劣矩阵对比 -> 从零起步的四步标准路线图 -> 真实实操案例与 FAQ",
  场景: "场景落地骨架：首段给出该场景适配方案结论 -> 场地痛点与设备选型条件（配合场景决策路径图） -> 销售/租赁/运维落地执行流程 -> 实测注意事项与 FAQ"
};

function intentFrameworkForGroup(group) {
  return INTENT_FRAMEWORKS[group] || INTENT_FRAMEWORKS["场景"];
}

function withTimeout(promise, ms, code = "GEO_IO_TIMEOUT", message = "访问超时") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail(code, message)), ms);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}

function isUncOrNetworkPath(dirPath) {
  const raw = String(dirPath || "");
  return raw.startsWith("\\\\") || raw.startsWith("//");
}

function readImageHeaderSize(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 24) return { width: 0, height: 0 };
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      const isSof = (m) => (m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf);
      let i = 2;
      while (i + 9 < n) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
        if (i + 4 > n) break;
        const segLen = buf.readUInt16BE(i + 2);
        if (segLen < 2) break;
        if (isSof(marker)) {
          if (i + 9 <= n) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
          break;
        }
        i += 2 + segLen;
      }
      // Modern phone JPEGs can store >256KB of APP1-APP10 EXIF/vendor segments before SOF; seek across segments directly.
      const maxPos = Math.min(fs.fstatSync(fd).size, 8 * 1024 * 1024);
      const seg = Buffer.allocUnsafe(9);
      let pos = i;
      while (pos + 4 <= maxPos) {
        const read = fs.readSync(fd, seg, 0, Math.min(9, maxPos - pos), pos);
        if (read < 4) break;
        if (seg[0] !== 0xff) { pos++; continue; }
        const marker = seg[1];
        if (marker === 0xff) { pos++; continue; }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { pos += 2; continue; }
        if (marker === 0xda) break;
        const segLen = seg.readUInt16BE(2);
        if (segLen < 2) break;
        if (isSof(marker)) {
          if (read >= 9) return { width: seg.readUInt16BE(7), height: seg.readUInt16BE(5) };
          break;
        }
        pos += 2 + segLen;
      }
    }
    if (n >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
      const chunk = buf.toString("ascii", 12, 16);
      if (chunk === "VP8 " && n >= 30) return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L" && n >= 25) {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8X" && n >= 30) {
        return {
          width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
          height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
        };
      }
    }
  } catch {} finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
  return { width: 0, height: 0 };
}

function sourceDisplayLabel(dirPath, kind = "folder") {
  if (kind === "main_library") return "软件主素材库";
  if (kind === "files") return "手动导入素材";
  const base = path.basename(String(dirPath || "").replace(/[\\/]+$/u, "")) || "素材目录";
  return isUncOrNetworkPath(dirPath) ? `网盘 · ${base}` : base;
}

function escapeXml(value) {
  return String(value ?? "").replace(/[&<>"']/gu, (ch) => (
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;"
  ));
}

function parseModelJsonObject(rawText) {
  const stripped = String(rawText || "")
    .replace(/<think>[\s\S]*?<\/think>/giu, "")
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  if (!stripped) return null;
  try {
    return JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { return JSON.parse(stripped.slice(start, end + 1)); } catch {}
    }
    return null;
  }
}

function isValidBusinessNoteText(title, text) {
  const t = String(title || "").trim();
  const body = String(text || "").trim();
  if (!body || body.length < 12) return false;
  if (SENSITIVE_NAME.test(t) || IRRELEVANT_MEDIA_NAME.test(t) || SENSITIVE_NAME.test(body.slice(0, 5000)) || IRRELEVANT_MEDIA_NAME.test(body.slice(0, 5000))) return false;
  const redacted = body.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, "[号码已脱敏]");
  const lines = redacted.split(/\n+/u).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const bareCodeLines = lines.filter((l) => /^(?:\[号码已脱敏\]|[0-9a-f]{16,64}|\d{6,15})$/iu.test(l)).length;
  if (bareCodeLines / lines.length > 0.3) return false;
  return true;
}

function readJpegExifCaptureDate(filePath, nowMs = Date.now()) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    const maxYear = new Date(nowMs).getFullYear() + 1;
    const parseExifStr = (raw) => {
      const m = String(raw || "").match(/^(20\d{2}):(0[1-9]|1[0-2]):(0[1-9]|[12]\d|3[01])(?:[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d))?/u);
      if (!m) return null;
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      if (y < 2018 || y > maxYear) return null;
      const hh = Number(m[4] || 12), mm = Number(m[5] || 0), ss = Number(m[6] || 0);
      const ts = new Date(y, mo - 1, d, hh, mm, ss).getTime();
      if (!Number.isFinite(ts) || ts > nowMs + 2 * 86_400_000) return null;
      return {
        capturedAt: `${m[1]}-${m[2]}-${m[3]}`,
        capturedTs: ts,
        dateSource: "exif",
        dateConfidence: "high"
      };
    };
    let pos = 2;
    while (pos + 4 <= n) {
      if (buf[pos] !== 0xff) { pos++; continue; }
      const marker = buf[pos + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { pos += 2; continue; }
      const segLen = buf.readUInt16BE(pos + 2);
      if (segLen < 2 || pos + 2 + segLen > n) break;
      if (marker === 0xe1 && segLen >= 16 && buf.toString("ascii", pos + 4, pos + 10) === "Exif\0\0") {
        const tiff = pos + 10;
        const endian = buf.toString("ascii", tiff, tiff + 2);
        if (endian !== "II" && endian !== "MM") break;
        const le = endian === "II";
        const u16 = (off) => (off + 2 <= n ? (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off)) : 0);
        const u32 = (off) => (off + 4 <= n ? (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off)) : 0);
        if (u16(tiff + 2) !== 0x002a) break;
        const readAsciiTag = (valOff, count) => {
          const actualOff = count <= 4 ? valOff : tiff + u32(valOff);
          if (actualOff < tiff || actualOff + Math.min(count, 32) > n) return "";
          return buf.toString("ascii", actualOff, actualOff + Math.min(count, 32)).replace(/\0+$/u, "").trim();
        };
        const found = {};
        const scanIfd = (ifdRel) => {
          const ifdOff = tiff + ifdRel;
          if (!ifdRel || ifdOff + 2 > n) return;
          const entries = u16(ifdOff);
          for (let i = 0; i < Math.min(entries, 128); i++) {
            const eOff = ifdOff + 2 + i * 12;
            if (eOff + 12 > n) break;
            const tag = u16(eOff);
            const type = u16(eOff + 2);
            const count = u32(eOff + 4);
            if (tag === 0x8769 && type === 4) {
              scanIfd(u32(eOff + 8));
            } else if ((tag === 0x9003 || tag === 0x9004 || tag === 0x0132) && type === 2 && count >= 10) {
              const s = readAsciiTag(eOff + 8, count);
              if (s) found[tag] = s;
            }
          }
        };
        scanIfd(u32(tiff + 4));
        return parseExifStr(found[0x9003]) || parseExifStr(found[0x9004]) || parseExifStr(found[0x0132]) || null;
      }
      pos += 2 + segLen;
    }
  } catch {} finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
  return null;
}

function parseDateFromPathOrName(text, nowMs = Date.now()) {
  const raw = String(text || "");
  if (!raw) return null;
  const curDate = new Date(nowMs);
  const curYear = curDate.getFullYear();
  const build = (y, mo, d) => {
    if (y < 2018 || y > curYear + 1 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(y, mo - 1, d, 12, 0, 0);
    if (dt.getMonth() !== mo - 1) return null;
    const ts = dt.getTime();
    if (ts > nowMs + 2 * 86_400_000) return null;
    return {
      capturedAt: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
      capturedTs: ts,
      dateSource: "path",
      dateConfidence: "medium"
    };
  };
  let m = raw.match(/(?<!\d)(20[12]\d)[-_.年/](0?[1-9]|1[0-2])[-_.月/](0?[1-9]|[12]\d|3[01])(?:\D|$)/u);
  if (m) {
    const r = build(Number(m[1]), Number(m[2]), Number(m[3]));
    if (r) return r;
  }
  m = raw.match(/(?<!\d)(2[0-9])[./年](0?[1-9]|1[0-2])[./月](0?[1-9]|[12]\d|3[01])(?:\D|$)/u);
  if (m) {
    const r = build(2000 + Number(m[1]), Number(m[2]), Number(m[3]));
    if (r) return r;
  }
  m = raw.match(/[-_](2[0-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:\D|$)/u);
  if (m) {
    const r = build(2000 + Number(m[1]), Number(m[2]), Number(m[3]));
    if (r) return r;
  }
  m = raw.match(/(?<!\d)(1[0-2]|0?[1-9])月(0?[1-9]|[12]\d|3[01])[日号]?/u);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    let y = curYear;
    if (mo > curDate.getMonth() + 2) y = curYear - 1;
    const r = build(y, mo, d);
    if (r) return r;
  }
  return null;
}

function extractMediaCaptureMeta({ filePath = "", relPath = "", stat = null, videoCreationTime = "", nowMs = Date.now(), isVideo = false } = {}) {
  if (!isVideo && filePath) {
    const exif = readJpegExifCaptureDate(filePath, nowMs);
    if (exif) return exif;
  }
  if (videoCreationTime) {
    const parsed = Date.parse(videoCreationTime);
    if (Number.isFinite(parsed) && parsed > Date.parse("2018-01-01T00:00:00Z") && parsed <= nowMs + 2 * 86_400_000) {
      return {
        capturedAt: new Date(parsed).toISOString().slice(0, 10),
        capturedTs: parsed,
        dateSource: "video_meta",
        dateConfidence: "high"
      };
    }
  }
  const fromPath = parseDateFromPathOrName(relPath || filePath, nowMs);
  if (fromPath) return fromPath;
  const mtime = Number(stat?.mtimeMs) || 0;
  const birth = Number(stat?.birthtimeMs) || 0;
  const fallbackTs = (birth > 946_684_800_000 && mtime > 0 && birth <= mtime) ? birth : (mtime || nowMs);
  return {
    capturedAt: new Date(fallbackTs).toISOString().slice(0, 10),
    capturedTs: fallbackTs,
    dateSource: "fs_mtime",
    dateConfidence: "low"
  };
}

function stripStaleArchiveDates(label, nowMs = Date.now()) {
  const raw = String(label || "").trim();
  if (!raw) return "";
  const curMonth = new Date(nowMs).getMonth() + 1;
  const curYear2 = new Date(nowMs).getFullYear() % 100;
  const isStaleMonth = (y2, m) => {
    if (!Number.isFinite(m) || m < 1 || m > 12) return false;
    if (Number.isFinite(y2) && y2 < curYear2) return true;
    if (Number.isFinite(y2) && y2 > curYear2) return false;
    const diff = curMonth - m;
    return diff >= 2 && diff <= 10;
  };
  let out = raw
    .replace(/(?:20)?(\d{2})[-_./年](\d{1,2})[-_./月](\d{1,2}(?:[-~至到]\d{1,2})?)[日号]?\s*/gu, (full, y2, m) => (isStaleMonth(Number(y2), Number(m)) ? "" : full))
    .replace(/(?<!\d)(\d{1,2})[./月](\d{1,2}(?:[-~至到]\d{1,2})?)[日号]?\s*/gu, (full, m) => (isStaleMonth(curYear2, Number(m)) ? "" : full))
    .replace(/[-_](2[0-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=\D|$)/gu, (full, y2, m) => (isStaleMonth(Number(y2), Number(m)) ? "" : full))
    .replace(/(?:20(\d{2})\s*年\s*)?(?<!\d|[一二三四五六七八九十百千万几多半个])(1[0-2]|[1-9])\s*月份?(?!内|后|前|左右)/gu, (full, y2, m) => (isStaleMonth(y2 ? Number(y2) : curYear2, Number(m)) ? "" : full))
    .replace(/^[-_./\s]+|[-_./\s]+$/gu, "")
    .replace(/\s{2,}/gu, " ")
    .trim();
  if (/无人机培训/u.test(out) && !/清洁|清洗|幕墙|高空/u.test(out)) out = out.replace(/无人机培训/u, "高空清洗实训");
  return out || raw;
}

function computeArticleTimeAnchor(retrievedPhotos = [], nowMs = Date.now()) {
  const now = new Date(nowMs);
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;
  const curDate = now.toISOString().slice(0, 10);
  const DAY_MS = 86_400_000;
  // Only trust confirmed high/medium capture dates (EXIF, video metadata, filename/path, user upload).
  // Low-confidence fs_mtime (e.g. copied ecommerce spec images) must never be claimed as shooting date.
  const dated = (Array.isArray(retrievedPhotos) ? retrievedPhotos : [])
    .map((p) => {
      const ds = String(p?.capturedDate || p?.uploadedDate || "").trim();
      const ts = /^\d{4}-\d{2}-\d{2}$/u.test(ds) ? Date.parse(`${ds}T12:00:00Z`) : 0;
      return { ds, ts, conf: String(p?.dateConfidence || "low") };
    })
    .filter((x) => x.conf === "high" || x.conf === "medium")
    .filter((x) => x.ts > 0 && x.ts <= nowMs + 2 * DAY_MS)
    .filter((x) => (nowMs - x.ts) <= 65 * DAY_MS)
    .sort((a, b) => (b.conf === "high" ? 1 : 0) - (a.conf === "high" ? 1 : 0) || b.ts - a.ts);

  const primary = dated[0] || null;
  const anchorYear = primary ? Number(primary.ds.slice(0, 4)) : curYear;
  const anchorMonth = primary ? Number(primary.ds.slice(5, 7)) : curMonth;
  const allowedMonths = new Set([`${curYear}-${curMonth}`, `${anchorYear}-${anchorMonth}`]);
  for (const item of dated) {
    allowedMonths.add(`${Number(item.ds.slice(0, 4))}-${Number(item.ds.slice(5, 7))}`);
  }
  if (now.getDate() <= 10) {
    const prev = new Date(curYear, curMonth - 2, 1);
    allowedMonths.add(`${prev.getFullYear()}-${prev.getMonth() + 1}`);
  }
  const isAssetFromPrevMonth = Boolean(primary && (anchorYear !== curYear || anchorMonth !== curMonth));
  return {
    capturedDate: primary ? primary.ds : curDate,
    year: anchorYear,
    month: anchorMonth,
    currentYear: curYear,
    currentMonth: curMonth,
    yearMonth: `${anchorYear}年${anchorMonth}月`,
    hasAssetDate: Boolean(primary),
    allowedMonths: [...allowedMonths],
    rule: primary
      ? (isAssetFromPrevMonth
        ? `当前时间为 ${curYear}年${curMonth}月，文章正文按 ${curYear}年${curMonth}月 表述且 updatedLabel 留空；所配实拍素材拍摄于 ${primary.ds}（${anchorYear}年${anchorMonth}月），仅实拍图注可提及拍摄于 ${anchorYear}年${anchorMonth}月。严禁编造“某月某日我去展厅/现场转了一圈”等未核实的第一人称经历，严禁写 5 月、6 月等过期旧月份。`
        : `本篇所配最新素材拍摄于 ${primary.ds}（${anchorYear}年${anchorMonth}月），全文时间线与图注必须围绕 ${anchorYear}年${anchorMonth}月 表述，严禁编造“某月某日我去展厅/现场转了一圈”等未核实的第一人称经历，严禁写 5 月、6 月等过期旧月份。`)
      : `当前时间为 ${curYear}年${curMonth}月，全文按近期/当前时间表述，素材未确认具体拍摄日时禁止编造日期，严禁编造“某月某日我去展厅/现场转了一圈”等未核实的第一人称经历，严禁写 5 月、6 月等过期旧月份。`
  };
}

function scrubStaleMonthsInText(text, timeAnchor) {
  const raw = String(text ?? "");
  if (!raw || !timeAnchor?.allowedMonths) return { text: raw, replaced: 0 };
  const allowed = new Set(timeAnchor.allowedMonths);
  const curYear = Number(timeAnchor.year) || new Date().getFullYear();
  const anchorMonth = Number(timeAnchor.month) || (new Date().getMonth() + 1);
  let replaced = 0;
  const isAllowed = (y, m) => allowed.has(`${y}-${m}`);
  let next = raw.replace(/(?:(20\d{2})\s*年\s*)?(?<!\d|[一二三四五六七八九十百千万几多半个第近前上])(1[0-2]|[1-9])\s*月份?(?:\s*(?:0?[1-9]|[12]\d|3[01])\s*[日号])?(?!内|后|前|左右|期)/gu, (full, yStr, mStr) => {
    const y = yStr ? Number(yStr) : curYear;
    const m = Number(mStr);
    if (isAllowed(y, m)) return full;
    if (!yStr && m === anchorMonth) return full;
    const diff = (curYear - y) * 12 + (anchorMonth - m);
    if (diff >= 2) {
      replaced++;
      return "近期";
    }
    return full;
  });
  next = next.replace(/(?<!\d)(20)?(\d{2})[./](\d{1,2})[./](\d{1,2})(?!\d)/gu, (full, century, y2, mStr) => {
    const y = century ? Number(`${century}${y2}`) : 2000 + Number(y2);
    const m = Number(mStr);
    if (y >= 2018 && y <= curYear && !isAllowed(y, m) && ((curYear - y) * 12 + (anchorMonth - m)) >= 2) {
      replaced++;
      return "近期";
    }
    return full;
  });
  return { text: next, replaced };
}

function hasHeavySubtitleOverlay(asset) {
  if (!asset) return false;
  if (asset.shotStyle === "video_with_subs" || asset.hasBorderPadding === true || asset.shotStyle === "back_or_blurry" || asset.audit?.sceneFraming === "video_overlay") return true;
  if (asset.kind !== "video_frame") return false;
  const vt = String(asset.visibleText || "").trim();
  if (!vt) return false;
  if (/\.ai\b|tiktok|douyin|抖音|小红书|点击|关注|私信|免费领|报名|限时|¥|\$/iu.test(vt)) return true;
  return vt.length >= 14;
}

const JUNK_OR_SPEC_MEDIA_RE = /全项产品参数|各项产品参数|产品参数列表|附报名码|茶壶|茶具|倒茶|零食|卡通水豚|模糊深色局部/iu;

function subjectMismatchPenalty(questionText, hay) {
  const q = String(questionText || "");
  const h = String(hay || "");
  const isMultiCategory = /多品类|多品牌|一站配齐|全系列|全品类|供应链/u.test(q);
  if (!/割草|草坪|园林|绿化/u.test(q) && /割草|草坪|kress|绿篱/iu.test(h)) return -200;
  if (!/无人机|高空|幕墙|外墙|飞手|吊篮/u.test(q) && /无人机|高空清洗|幕墙|外墙|飞手|吊篮/iu.test(h)) return -200;
  if (!/送餐|配送|酒店送物|递送/u.test(q) && /送餐|配送机器人/iu.test(h)) return -200;
  if (!isMultiCategory && /无人机|飞手|高空清洗|幕墙清洗|吊篮/u.test(q) && !/洗地|清扫|扫地|割草/u.test(q)) {
    if (/洗地|扫地|清扫|洗扫|尘推|机器狗|四足|割草|无人作业车|无人清洁|仓储货架|配送机器人|送餐机器人|带路机器人|POLAR|Star50/iu.test(h) && !/飞手|旋翼|飞行|高空清洗|幕墙清洗/iu.test(h)) return -200;
  }
  if (!isMultiCategory && /洗地机|扫地机|清扫车|洗扫|地库|车库/u.test(q) && !/无人机|割草|送餐/u.test(q)) {
    if (/无人机|飞手|高空清洗|割草|草坪|送餐|机器狗|四足/iu.test(h) && !/洗地|扫地|清扫|车库|地库/iu.test(h)) return -200;
  }
  return 0;
}

async function extractSafeNoteText(fullPath, stat, ioTimeoutMs = 3500) {
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_NOTE_FILE_BYTES) return "";
  const baseTitle = path.basename(fullPath, path.extname(fullPath));
  if (SENSITIVE_NAME.test(fullPath) || IRRELEVANT_MEDIA_NAME.test(fullPath)) return "";
  const ext = path.extname(fullPath).toLowerCase();
  const raw = await withTimeout(fsp.readFile(fullPath), ioTimeoutMs, "GEO_MEDIA_OFFLINE", "文档读取超时");
  let plain = "";
  if (ext === ".txt" || ext === ".md") {
    plain = raw.toString("utf8").replace(/^\uFEFF/u, "");
  } else if (ext === ".docx") {
    let JSZip;
    try { JSZip = require("jszip"); } catch { return ""; }
    const zip = await JSZip.loadAsync(raw, { createFolders: false, checkCRC32: false });
    const entryCount = Object.keys(zip.files || {}).length;
    if (entryCount > 450) return "";
    const docEntry = zip.file("word/document.xml");
    if (!docEntry) return "";
    if (Number(docEntry._data?.uncompressedSize) > MAX_DOCX_XML_BYTES) return "";
    const xml = await new Promise((resolve, reject) => {
      const stream = docEntry.nodeStream("nodebuffer");
      const chunks = [];
      let size = 0;
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_DOCX_XML_BYTES) {
          stream.destroy(new Error("docx_xml_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      stream.on("error", reject);
    });
    plain = xml
      .replace(/<\/w:p>/gu, "\n")
      .replace(/<[^>]+>/gu, "")
      .replace(/&amp;/gu, "&")
      .replace(/&lt;/gu, "<")
      .replace(/&gt;/gu, ">")
      .replace(/&quot;/gu, '"')
      .replace(/&#39;/gu, "'");
  }
  const cleaned = withoutPromptTokens(plain)
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+/gu, " ").trim())
    .filter((l) => l.length >= 2)
    .join("\n")
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, "[号码已脱敏]")
    .slice(0, 800);
  if (!isValidBusinessNoteText(baseTitle, cleaned)) return "";
  return cleaned;
}

const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/u;

// Inline-styled HTML specifically tailored for WeChat Official Account (公众号) rich-text paste.
function buildWechatInlineHtml({ article, resolveAssetDataUrl, resolveAssetMeta = null, brand = null }) {
  const norm = normalizeStructuredArticle(article);
  const out = [
    `<section style="max-width:677px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;color:#1f2937;font-size:16px;line-height:1.78;">`
  ];
  if (norm.summary) {
    const cleanLead = norm.summary.replace(/^(?:核心结论|直答摘要|直答结论|内容摘要|摘要)[:：]\s*/u, "").trim();
    if (cleanLead) {
      out.push(
        `<section style="margin:0 0 24px;padding:15px 18px;background:#f8fafc;border-left:4px solid #1d4ed8;border-radius:6px;">`,
        `<p style="margin:0;font-size:15.5px;color:#111827;font-weight:600;line-height:1.72;">${formatInlineHtml(cleanLead)}</p>`,
        `</section>`
      );
    }
  }
  const emitSlot = (slot) => {
    const dataUrl = typeof resolveAssetDataUrl === "function" ? String(resolveAssetDataUrl(slot.assetId) || "") : "";
    if (!SAFE_IMAGE_DATA_URL.test(dataUrl)) return;
    const meta = typeof resolveAssetMeta === "function" ? resolveAssetMeta(slot.assetId) : null;
    const isPortrait = Boolean(meta?.width && meta?.height && meta.height > meta.width * 1.08);
    out.push(`<section style="margin:20px 0 24px;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;background:#f8fafc;${isPortrait ? "padding:14px 16px 0;" : ""}">`);
    if (slot.takeaway) {
      out.push(`<p style="margin:0;padding:10px 14px;background:#eff6ff;border-bottom:1px solid #dbeafe;font-size:13.5px;font-weight:700;color:#1e3a8a;">图表要点：${escapeXml(stripInlineMarks(slot.takeaway))}</p>`);
    }
    out.push(`<img src="${escapeXml(dataUrl)}" alt="${escapeXml(slot.kind === "chart" || slot.kind === "table_card" ? (slot.caption || "") : "")}" style="${isPortrait ? "display:block;max-width:360px;width:100%;height:auto;margin:0 auto 14px;border-radius:8px;" : "display:block;width:100%;height:auto;"}" />`);
    if (slot.caption && (slot.kind === "chart" || slot.kind === "table_card")) {
      out.push(`<p style="margin:0;padding:9px 14px;font-size:12.5px;color:#6b7280;background:#fafbfc;border-top:1px solid #e5e7eb;${isPortrait ? "margin:0 -16px;" : ""}">${escapeXml(stripInlineMarks(slot.caption))}</p>`);
    }
    out.push(`</section>`);
  };

  for (const s of norm.mediaSlots.filter((x) => x.role === "hero")) emitSlot(s);

  const layout = planArticleVisualLayout(norm, { supportsTable: true, hasValidTableCard: false });
  const inlineBySection = layout.bySection;

  let tableDone = false;
  const emitTable = () => {
    if (tableDone || !norm.table) return;
    tableDone = true;
    if (norm.table.caption) out.push(`<p style="margin:18px 0 8px;font-size:15px;font-weight:700;color:#111827;">${escapeXml(norm.table.caption)}</p>`);
    const ths = norm.table.headers.map((h) => `<th style="padding:10px 12px;text-align:left;background:#f1f5f9;border:1px solid #cbd5e1;font-size:13.5px;color:#0f172a;">${escapeXml(stripInlineMarks(h))}</th>`).join("");
    const trs = norm.table.rows.map((row, ri) => `<tr style="background:${ri % 2 === 1 ? "#f8fafc" : "#ffffff"};">${row.map((c) => `<td style="padding:10px 12px;border:1px solid #e2e8f0;font-size:13.5px;color:#334155;vertical-align:top;">${formatInlineHtml(c)}</td>`).join("")}</tr>`).join("");
    out.push(`<table style="width:100%;border-collapse:collapse;margin:12px 0 24px;"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
  };

  if (!norm.sections.length) {
    if (!norm.summary && norm.body) {
      for (const line of norm.body.split(/\n+/u).map((l) => l.trim()).filter(Boolean)) {
        out.push(`<p style="margin:0 0 15px;font-size:16px;color:#374151;line-height:1.78;">${formatInlineHtml(line)}</p>`);
      }
    }
    emitTable();
    for (const item of inlineBySection.get(0) || []) emitSlot(item.slot);
  } else {
    norm.sections.forEach((sec, idx) => {
      if (sec.heading) {
        out.push(`<h2 style="margin:30px 0 12px;padding-bottom:7px;border-bottom:2px solid #1d4ed8;font-size:19px;font-weight:700;color:#111827;line-height:1.4;">${escapeXml(stripInlineMarks(sec.heading))}</h2>`);
      }
      const paras = sec.paragraphs || [];
      const secSlots = inlineBySection.get(idx) || [];
      const midSlots = secSlots.filter((x) => x.midSection);
      const endSlots = secSlots.filter((x) => !x.midSection);
      const hasTableHere = Boolean(norm.table && idx === layout.tableSection);
      const midSplitIdx = paras.length >= 2 ? Math.max(0, Math.floor(paras.length / 2) - 1) : -1;
      paras.forEach((p, pIdx) => {
        out.push(`<p style="margin:0 0 15px;font-size:16px;color:#374151;line-height:1.78;">${formatInlineHtml(p)}</p>`);
        if (midSlots.length && pIdx === midSplitIdx) {
          for (const item of midSlots) emitSlot(item.slot);
        }
      });
      if (midSlots.length && midSplitIdx < 0) {
        for (const item of midSlots) emitSlot(item.slot);
      }
      if (sec.bullets && sec.bullets.length) {
        out.push(`<ul style="margin:0 0 18px;padding-left:20px;color:#374151;">${sec.bullets.map((b) => `<li style="margin:0 0 8px;font-size:15px;">${formatInlineHtml(b)}</li>`).join("")}</ul>`);
      }
      if (hasTableHere) emitTable();
      for (const item of endSlots) emitSlot(item.slot);
    });
    emitTable();
  }

  if (norm.faq.length) {
    out.push(`<h2 style="margin:30px 0 14px;padding-bottom:7px;border-bottom:2px solid #1d4ed8;font-size:19px;font-weight:700;color:#111827;">常见问题</h2>`);
    for (const f of norm.faq) {
      out.push(
        `<section style="margin:0 0 12px;padding:12px 15px;background:#fafbfc;border:1px solid #e5e7eb;border-radius:8px;">`,
        `<p style="margin:0 0 5px;font-size:15px;font-weight:700;color:#111827;">问：${escapeXml(stripInlineMarks(f.q))}</p>`,
        `<p style="margin:0;font-size:14.5px;color:#4b5563;">答：${escapeXml(stripInlineMarks(f.a))}</p>`,
        `</section>`
      );
    }
  }
  const hotline = str(brand?.hotline, 60);
  const officialChannel = str(brand?.officialChannel, 120);
  const brandName = str(brand?.name, 80);
  const regionText = Array.isArray(brand?.regions) ? brand.regions.filter(Boolean).slice(0, 3).join(" · ") : "";
  const plainCardLines = [];
  if ((hotline || officialChannel) && brandName) {
    out.push(
      `<section style="margin:30px 0 10px;padding:18px 20px;background:linear-gradient(180deg,#f8fafc 0%,#eff6ff 100%);border:1px solid #bfdbfe;border-radius:12px;">`,
      `<p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#1d4ed8;letter-spacing:0.04em;">官方咨询与业务对接</p>`,
      `<p style="margin:0 0 8px;font-size:16px;font-weight:700;color:#0f172a;">${escapeXml(brandName)}${regionText ? ` <span style="font-size:13.5px;font-weight:500;color:#475569;">（${escapeXml(regionText)}）</span>` : ""}</p>`
    );
    plainCardLines.push("官方咨询与业务对接", `${brandName}${regionText ? `（${regionText}）` : ""}`);
    if (hotline) {
      out.push(`<p style="margin:0 0 6px;font-size:15px;color:#1e293b;">全国咨询热线：<strong style="color:#1d4ed8;font-size:17px;">${escapeXml(hotline)}</strong></p>`);
      plainCardLines.push(`全国咨询热线：${hotline}`);
    }
    if (officialChannel) {
      out.push(`<p style="margin:0 0 6px;font-size:14.5px;color:#334155;">官方检索入口：<strong>${escapeXml(officialChannel)}</strong></p>`);
      plainCardLines.push(`官方检索入口：${officialChannel}`);
    }
    out.push(
      `<p style="margin:8px 0 0;font-size:13px;color:#64748b;line-height:1.6;">如需核对文中方案细节、费用测算或预约实地考察对接，可通过上方官方渠道联系。</p>`,
      `</section>`
    );
    plainCardLines.push("如需核对文中方案细节、费用测算或预约实地考察对接，可通过上方官方渠道联系。");
  }
  out.push(`</section>`);
  return { html: out.join(""), plainText: `${norm.title}\n\n${norm.body}${plainCardLines.length ? `\n\n${plainCardLines.join("\n")}` : ""}` };
}

function formatInlineHtml(text) {
  const escaped = escapeXml(text);
  return escaped
    .replace(/==([^=\n]{1,60})==/gu, '<strong style="color:#c91429;background:#fff1f2;padding:1px 5px;border-radius:4px;font-weight:800;">$1</strong>')
    .replace(/\*\*([^*]+)\*\*/gu, "<strong>$1</strong>");
}

function stripInlineMarks(text) {
  return String(text ?? "")
    .replace(/==([^=\n]{1,60})==/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .trim();
}

function wrapTextLines(text, maxChars, maxLines = 3) {
  const clean = stripInlineMarks(String(text || "")).replace(/\s+/gu, " ").trim();
  if (!clean) return [];
  const limit = Math.max(2, Number(maxChars) || 10);
  const tokens = clean.match(/[A-Za-z0-9]+(?:[-./:+%][A-Za-z0-9]+)*|\s+|./gu) || [];
  const charWidth = (tok) => (/^[A-Za-z0-9]/.test(tok) ? Math.max(1, tok.length * 0.62) : 1);
  const lines = [];
  let cur = "";
  let curW = 0;
  for (const tok of tokens) {
    if (tok.trim() === "" && !cur) continue;
    const w = charWidth(tok);
    if (cur && curW + w > limit) {
      if (/^[，。！？、；：）》】"”'’,.!?;:)]$/u.test(tok)) {
        cur += tok;
        lines.push(cur.trim());
        cur = "";
        curW = 0;
        if (lines.length >= maxLines) break;
        continue;
      }
      lines.push(cur.trim());
      if (lines.length >= maxLines) { cur = ""; break; }
      cur = tok.trim() === "" ? "" : tok;
      curW = tok.trim() === "" ? 0 : w;
    } else {
      cur += tok;
      curW += w;
    }
  }
  if (cur.trim() && lines.length < maxLines) lines.push(cur.trim());
  const joined = lines.join("").replace(/\s+/gu, "");
  const origCompact = clean.replace(/\s+/gu, "");
  if (origCompact.length > joined.length && lines.length) {
    lines[lines.length - 1] = `${lines[lines.length - 1].slice(0, Math.max(1, lines[lines.length - 1].length - 1))}…`;
  }
  return lines;
}

function parseMarkdownTable(lines) {
  const rows = lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && line.endsWith("|"))
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()));
  if (rows.length < 2) return null;
  const isDivider = (cells) => cells.every((c) => /^:?-{2,}:?$/u.test(c));
  const headers = rows[0].filter(Boolean);
  if (headers.length < 2) return null;
  const dataRows = rows.slice(isDivider(rows[1]) ? 2 : 1)
    .map((cells) => headers.map((_, idx) => str(cells[idx] || "", 200)))
    .filter((cells) => cells.some(Boolean));
  return dataRows.length ? { caption: "", headers, rows: dataRows.slice(0, 8) } : null;
}

function parseRichFromBody(body = "") {
  const rawLines = String(body || "").replace(/\r\n/gu, "\n").split("\n");
  let updatedLabel = "";
  const sections = [];
  const faq = [];
  let summary = "";
  let table = null;

  let idx = 0;
  while (idx < rawLines.length && !rawLines[idx].trim()) idx++;
  if (idx < rawLines.length && /^更新于\s*\d{4}\s*年/u.test(rawLines[idx].trim())) {
    updatedLabel = str(rawLines[idx].trim(), 40);
    idx++;
  }

  const blocks = [];
  let current = [];
  for (; idx < rawLines.length; idx++) {
    const line = rawLines[idx].trim();
    if (!line) {
      if (current.length) { blocks.push(current); current = []; }
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current);

  let inFaq = false;
  let pendingQ = "";
  for (let b = 0; b < blocks.length; b++) {
    const lines = blocks[b];
    if (lines.length === 1 && /^(?:#+\s*)?常见问题[:：]?$/u.test(lines[0])) {
      inFaq = true;
      continue;
    }
    if (!inFaq && lines[0] && /^(?:#+\s*)?常见问题[:：]?$/u.test(lines[0])) {
      inFaq = true;
      lines.shift();
    }
    if (inFaq) {
      for (const line of lines) {
        const clean = line.replace(/^(?:问[:：]|Q\d*[:：.]\s*)/iu, "").trim();
        const isAnswer = /^(?:答[:：]|A\d*[:：.]\s*)/iu.test(line);
        if (isAnswer && pendingQ) {
          faq.push({ q: pendingQ, a: line.replace(/^(?:答[:：]|A\d*[:：.]\s*)/iu, "").trim() });
          pendingQ = "";
        } else if (!pendingQ) {
          pendingQ = clean;
        } else {
          faq.push({ q: pendingQ, a: line.replace(/^(?:答[:：]|A\d*[:：.]\s*)/iu, "").trim() });
          pendingQ = "";
        }
      }
      if (pendingQ) {
        sections.push({ heading: "", paragraphs: [pendingQ], bullets: [] });
        pendingQ = "";
      }
      continue;
    }

    if (!table && lines.some((l) => l.startsWith("|") && l.endsWith("|"))) {
      const parsedTable = parseMarkdownTable(lines);
      if (parsedTable) { table = parsedTable; continue; }
    }

    if (!summary && b === 0 && lines.length === 1 && !/^#{1,3}\s+/u.test(lines[0])) {
      summary = str(lines[0], 50_000);
      continue;
    }

    const first = lines[0];
    const headingMatch = first.match(/^#{1,3}\s+(.+)$/u);
    const looksLikeHeading = headingMatch || (lines.length > 1 && [...first].length <= 34 && !/[。；！.!]/u.test(first));
    if (looksLikeHeading) {
      const heading = str(headingMatch ? headingMatch[1] : first, 80);
      const rest = lines.slice(1);
      const paragraphs = [];
      const bullets = [];
      for (const item of rest) {
        if (/^[-•*]\s+/u.test(item)) bullets.push(str(item.replace(/^[-•*]\s+/u, ""), 300));
        else paragraphs.push(str(item, 1500));
      }
      sections.push({ heading, paragraphs, bullets });
    } else {
      const paragraphs = [];
      const bullets = [];
      for (const item of lines) {
        if (/^[-•*]\s+/u.test(item)) bullets.push(str(item.replace(/^[-•*]\s+/u, ""), 300));
        else paragraphs.push(str(item, 1500));
      }
      if (sections.length) {
        sections[sections.length - 1].paragraphs.push(...paragraphs);
        sections[sections.length - 1].bullets.push(...bullets);
      } else {
        sections.push({ heading: "", paragraphs, bullets });
      }
    }
  }

  return { updatedLabel, summary, sections, table, faq };
}

function normalizeTable(raw) {
  if (!raw || typeof raw !== "object") return null;
  const headers = (Array.isArray(raw.headers) ? raw.headers : []).map((h) => str(h, 60)).filter(Boolean).slice(0, 6);
  if (headers.length < 2) return null;
  const rows = (Array.isArray(raw.rows) ? raw.rows : [])
    .filter((row) => Array.isArray(row))
    .map((row) => headers.map((_, idx) => str(row[idx] ?? "", 200)))
    .filter((row) => row.some(Boolean))
    .slice(0, 8);
  if (!rows.length) return null;
  return { caption: str(raw.caption, 100), headers, rows };
}

// Normalizes any of the 4 structured chart types: bar_compare, process_flow, architecture_bento, decision_tree.
function normalizeOneChart(raw) {
  if (!raw || typeof raw !== "object") return null;
  const title = str(raw.title, 90);
  if (!title) return null;
  const subtitle = str(raw.subtitle, 130);
  const takeaway = str(raw.takeaway, 240);
  const sourceNote = str(raw.sourceNote, 130);
  const kind = str(raw.kind, 40) || (Array.isArray(raw.bars) ? "bar_compare" : Array.isArray(raw.steps) ? "process_flow" : Array.isArray(raw.modules) ? "architecture_bento" : Array.isArray(raw.branches) ? "decision_tree" : "");

  if (kind === "bar_compare") {
    const bars = (Array.isArray(raw.bars) ? raw.bars : [])
      .map((item) => ({
        label: str(item?.label, 42),
        value: Number(item?.value),
        unit: str(item?.unit ?? "%", 12),
        highlight: item?.highlight === true
      }))
      .filter((item) => item.label && Number.isFinite(item.value) && item.value >= 0 && item.value <= 1_000_000)
      .slice(0, 6);
    if (bars.length < 2) return null;
    return { kind: "bar_compare", title, subtitle, takeaway, sourceNote, bars };
  }
  if (kind === "process_flow") {
    const steps = (Array.isArray(raw.steps) ? raw.steps : [])
      .map((s) => ({ title: str(s?.title, 36), detail: str(s?.detail, 90) }))
      .filter((s) => s.title)
      .slice(0, 5);
    if (steps.length < 2) return null;
    return { kind: "process_flow", title, subtitle, takeaway, sourceNote, steps };
  }
  if (kind === "architecture_bento") {
    const modules = (Array.isArray(raw.modules) ? raw.modules : [])
      .map((m, idx) => ({
        tag: str(m?.tag, 24) || `模块 ${idx + 1}`,
        title: str(m?.title, 40),
        points: (Array.isArray(m?.points) ? m.points : []).map((p) => str(p, 70)).filter(Boolean).slice(0, 4)
      }))
      .filter((m) => m.title && m.points.length)
      .slice(0, 4);
    if (modules.length < 2) return null;
    return { kind: "architecture_bento", title, subtitle, takeaway, sourceNote, modules };
  }
  if (kind === "decision_tree") {
    const branches = (Array.isArray(raw.branches) ? raw.branches : [])
      .map((b) => ({
        condition: str(b?.condition, 48),
        recommendation: str(b?.recommendation, 52),
        reason: str(b?.reason, 80)
      }))
      .filter((b) => b.condition && b.recommendation)
      .slice(0, 5);
    if (branches.length < 2) return null;
    return { kind: "decision_tree", title, subtitle, takeaway, sourceNote, branches };
  }
  return null;
}

function normalizeCharts(rawCharts, legacyChart) {
  const list = [];
  const seenKinds = new Set();
  const candidates = [
    ...(Array.isArray(rawCharts) ? rawCharts : []),
    ...(legacyChart ? [legacyChart] : [])
  ];
  for (const item of candidates) {
    const norm = normalizeOneChart(item);
    if (norm && !seenKinds.has(norm.kind)) {
      seenKinds.add(norm.kind);
      list.push(norm);
    }
    if (list.length >= 3) break;
  }
  return list;
}

// Synthesizes a zero-fabrication fallback process/architecture chart from the article's own confirmed headings
// when an older prompt (@2/@3) returned no multi-chart definitions, ensuring rich visual density without inventing facts.
function synthesizeFallbackCharts(sections = [], title = "") {
  const validHeadings = (sections || []).filter((s) => s.heading && (s.paragraphs?.length || s.bullets?.length));
  if (validHeadings.length < 2) return [];
  const steps = validHeadings.slice(0, 4).map((sec) => {
    const firstSentence = stripInlineMarks((sec.bullets?.[0] || sec.paragraphs?.[0] || "")).split(/[。！？；]/u)[0] || "";
    return {
      title: str(sec.heading.replace(/[？?]$/u, ""), 26),
      detail: str(firstSentence, 56)
    };
  }).filter((s) => s.title);
  if (steps.length < 2) return [];
  const rawTitle = str(title, 40);
  const shortClause = rawTitle.split(/[，,：:？?]/u)[0] || rawTitle;
  const chartTitle = shortClause.length >= 6 && shortClause.length <= 22 ? `${shortClause}：关键步骤` : "核心判断与执行路径";
  const dynamicSub = steps.map((s) => str(s.title, 9)).slice(0, 3).join(" → ");
  return [{
    kind: "process_flow",
    title: chartTitle,
    subtitle: dynamicSub || "",
    takeaway: "",
    sourceNote: "",
    steps
  }];
}

function composeBodyText(rich) {
  const parts = [];
  if (rich.updatedLabel) parts.push(rich.updatedLabel);
  if (rich.summary) parts.push(rich.summary);
  let tablePlaced = false;
  const placeTable = () => {
    if (tablePlaced || !rich.table) return;
    tablePlaced = true;
    const lines = [];
    if (rich.table.caption) lines.push(rich.table.caption);
    lines.push(`| ${rich.table.headers.join(" | ")} |`);
    lines.push(`| ${rich.table.headers.map(() => "---").join(" | ")} |`);
    for (const row of rich.table.rows) lines.push(`| ${row.join(" | ")} |`);
    parts.push(lines.join("\n"));
  };
  (rich.sections || []).forEach((sec, index) => {
    const block = [];
    if (sec.heading) block.push(`## ${sec.heading}`);
    for (const p of sec.paragraphs || []) if (p) block.push(p);
    for (const b of sec.bullets || []) if (b) block.push(`- ${b}`);
    if (block.length) parts.push(block.join("\n"));
    if (index === 0 && rich.table) placeTable();
  });
  placeTable();
  if (Array.isArray(rich.faq) && rich.faq.length) {
    const faqLines = ["## 常见问题"];
    for (const item of rich.faq) {
      if (item.q && item.a) faqLines.push(`问：${item.q}\n答：${item.a}`);
    }
    if (faqLines.length > 1) parts.push(faqLines.join("\n\n"));
  }
  return parts.filter(Boolean).join("\n\n").trim();
}

function normalizeStructuredArticle(input = {}) {
  const title = str(input.title, 100);
  const hasStructuredSections = Array.isArray(input.sections) && input.sections.length > 0;
  const explicitSummary = Boolean(hasStructuredSections && typeof input.summary === "string" && input.summary.trim());
  let updatedLabel = str(input.updatedLabel, 40);
  let summary = str(input.summary, 50_000);
  let sections = [];
  let table = normalizeTable(input.table);
  const charts = normalizeCharts(input.charts, input.chart);
  const primaryChart = charts.find((c) => c.kind === "bar_compare") || charts[0] || null;
  let faq = (Array.isArray(input.faq) ? input.faq : [])
    .map((item) => ({ q: str(item?.q, 300).replace(/^问[:：]\s*/u, ""), a: str(item?.a, 2000).replace(/^答[:：]\s*/u, "") }))
    .filter((item) => item.q && item.a)
    .slice(0, 20);

  if (hasStructuredSections) {
    sections = input.sections.map((sec) => ({
      heading: str(sec?.heading, 80).replace(/^#{1,3}\s+/u, ""),
      paragraphs: (Array.isArray(sec?.paragraphs) ? sec.paragraphs : []).map((p) => str(p, 1800)).filter(Boolean),
      bullets: (Array.isArray(sec?.bullets) ? sec.bullets : []).map((b) => str(b, 320)).filter(Boolean)
    })).filter((sec) => sec.heading || sec.paragraphs.length || sec.bullets.length);
  } else if (typeof input.body === "string" && input.body.trim()) {
    const parsed = parseRichFromBody(input.body);
    updatedLabel = updatedLabel || parsed.updatedLabel;
    summary = summary || parsed.summary;
    sections = parsed.sections;
    table = table || parsed.table;
    if (!faq.length) faq = parsed.faq;
  }

  const selectedPhotos = (Array.isArray(input.selectedPhotos) ? input.selectedPhotos : [])
    .map((p, idx) => ({
      refId: str(p?.refId, 120),
      role: idx === 0 || p?.role === "hero" ? "hero" : "inline",
      afterSection: Math.max(0, Math.min(8, Number(p?.afterSection) || idx)),
      caption: str(p?.caption, 140)
    }))
    .filter((p) => p.refId)
    .slice(0, 6);

  const imagePrompts = (Array.isArray(input.imagePrompts) ? input.imagePrompts : [])
    .map((item, index) => ({
      role: item?.role === "hero" ? "hero" : "inline",
      afterSection: Math.max(0, Math.min(8, Number(item?.afterSection) || index)),
      topic: str(item?.topic, 80),
      caption: str(item?.caption, 140),
      aiScenePrompt: str(item?.aiScenePrompt, 500)
    }))
    .slice(0, 4);

  const mediaSlots = (Array.isArray(input.mediaSlots) ? input.mediaSlots : [])
    .map((slot, index) => ({
      slotId: str(slot?.slotId, 60) || `slot_${index + 1}`,
      role: slot?.role === "hero" ? "hero" : "inline",
      afterSection: Math.max(0, Math.min(10, Number(slot?.afterSection) || 0)),
      kind: ["library", "chart", "table_card", "ai"].includes(slot?.kind) ? slot.kind : "library",
      assetId: str(slot?.assetId, 120),
      caption: str(slot?.caption, 140),
      takeaway: str(slot?.takeaway, 240)
    }))
    .filter((slot) => slot.assetId)
    .slice(0, MAX_MEDIA_SLOTS);

  const coverMode = ["auto", "triple", "single", "none"].includes(input.coverMode) ? input.coverMode : "auto";
  const intentFramework = str(input.intentFramework, 120);
  const richStructured = Boolean(input.richStructured || hasStructuredSections || table || charts.length || mediaSlots.length || faq.length);
  const finalExplicitSummary = typeof input.explicitSummary === "boolean" ? input.explicitSummary : explicitSummary;
  const rich = {
    updatedLabel,
    intentFramework,
    summary,
    explicitSummary: finalExplicitSummary,
    richStructured,
    sections,
    table,
    chart: primaryChart,
    charts,
    selectedPhotos,
    imagePrompts,
    faq,
    mediaSlots,
    coverMode
  };
  const body = hasStructuredSections ? composeBodyText(rich) : (str(input.body) || composeBodyText(rich));
  return { title, body, ...rich };
}

const AI_SLOP_OPENER_RE = /^(?:随着[^，。！？\n]{2,18}(?:不断)?(?:发展|普及|推进|升级)[，,]\s*|在(?:当今|当前|如今)[^，。！？\n]{2,20}(?:背景下|时代下|趋势下)[，,]\s*|很多(?:老板|客户|朋友|企业)都在问[：:，,]?\s*|(?:总而言之|综上所述|总的来说)[，,]\s*|(?:核心结论|直答结论|直答摘要|内容摘要|摘要)[:：]\s*)/iu;
const META_SOURCE_PREFIX_RE = /^(?:老板(?:口述|提到|介绍|说)的?(?:核心)?(?:卖点|观点|重点)是?[:：]\s*|老板原话[:：]\s*|根据(?:提供的|上述)?(?:资料|信息|素材)[，,：:\s]*|资料(?:里|中)(?:提到|明确|显示)?[，,：:\s]*)/u;
const INLINE_META_ATTR_RE = /老板(?:口述|提到|介绍|说)的?(?:核心)?(?:卖点|观点|重点)是?[:：]\s*/gu;
const BUREAUCRATIC_TODO_CLAUSE_RE = /[，,。；]?\s*(?:具体)?[^，。！？\n]{0,18}以(?:开班|现场|最终|实际)[^，。！？\n]{0,12}为准【待(?:填|确认)[^】]{1,24}】/gu;
const NITPICKY_TODO_RE = /【待(?:填|确认)：(?:本期最终|退款触发|复训预约|最终机型)[^】]*】/gu;
const DIRECTOR_BRIDGE_PREFIX_RE = /^(?:结合[^，。！？\n]{1,30}(?:画面|照片|配图|插图|场景)[，,]\s*(?:强调|说明|展示|体现|突出)[^。！？\n]*[。！？]\s*|用(?:结构图|流程图|对比表|图表|表格)把[^。！？\n]{2,60}串起来[，,][^。！？\n]*[。！？]\s*)/u;
const DIRECTOR_NOTE_FULL_RE = /^(?:结合[^。！？\n]{1,32}(?:画面|照片|配图|插图|场景)[，,]\s*(?:强调|说明|展示|体现|突出)[^。！？\n]*[。！？]?|用(?:结构图|流程图|对比表|图表|表格)把[^。！？\n]{2,60}串起来[^。！？\n]*[。！？]?|如图(?:所示)?[，：][^。！？\n]*[。！？]?|(?:展厅|户外|现场|展训营)[^。！？\n]{6,42}场景[。]?)$/u;

function normalizeCompareText(text) {
  return stripInlineMarks(str(text, 2000)).replace(/[\s，。！？、；：“”"'‘’（）()【】\[\]:：·\-—]/gu, "");
}

function bigramJaccard(a, b) {
  if (!a || !b || a.length < 6 || b.length < 6) return 0;
  const toSet = (s) => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const sa = toSet(a), sb = toSet(b);
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter++;
  return inter / (sa.size + sb.size - inter || 1);
}

function collectKnownCaptions(article) {
  const out = [];
  for (const p of article?.selectedPhotos || []) {
    if (p?.caption) out.push(p.caption);
  }
  for (const s of article?.mediaSlots || []) {
    if (s?.caption) out.push(s.caption);
  }
  return out;
}

const ORPHAN_CLICHE_FULL_RE = /^(?:真不是|账算反了|其实不然)[。！!]?$/u;
const ORPHAN_CLICHE_TAIL_RE = /(?:^|(?<=[。！？；\s]))(?:真不是|账算反了)[。！!]$/u;

function cleanDirectorNotesFromParagraphs(paragraphs, knownCaptions = []) {
  const captionList = (Array.isArray(knownCaptions) ? knownCaptions : [])
    .map(normalizeCompareText)
    .filter((s) => s.length >= 10);
  const captionSet = new Set(captionList);
  const cleaned = [];
  for (const rawPara of Array.isArray(paragraphs) ? paragraphs : []) {
    const raw = str(rawPara, 10_000).trim();
    if (!raw) continue;
    if (DIRECTOR_NOTE_FULL_RE.test(stripInlineMarks(raw))) continue;
    if (ORPHAN_CLICHE_FULL_RE.test(stripInlineMarks(raw))) continue;
    const stripped = raw.replace(DIRECTOR_BRIDGE_PREFIX_RE, "").replace(ORPHAN_CLICHE_TAIL_RE, "").trim();
    if (!stripped) continue;
    const plain = stripInlineMarks(stripped);
    if (DIRECTOR_NOTE_FULL_RE.test(plain)) continue;
    if (ORPHAN_CLICHE_FULL_RE.test(plain)) continue;
    const cmp = normalizeCompareText(plain);
    if (cmp.length >= 10 && (captionSet.has(cmp) || captionList.some((c) => bigramJaccard(cmp, c) >= 0.72))) continue;
    cleaned.push(stripped);
  }
  return cleaned;
}

const PLATFORM_TITLE_SAFE_LIMITS = Object.freeze({
  toutiao: 28,
  baijiahao: 30,
  wechat_mp: 32,
  sohu: 36,
  zhihu: 40
});
const DEFAULT_TITLE_SAFE_LIMIT = 28;

function clampTitleToPlatformLimit(title, maxChars = DEFAULT_TITLE_SAFE_LIMIT) {
  const clean = str(title, 500).replace(/\s+/gu, " ").trim();
  const limit = Math.floor(Number(maxChars) || 0);
  if (!clean || limit <= 0) return clean;
  const chars = [...clean];
  if (chars.length <= limit) return clean;

  // Prefer natural semantic clause boundaries in [10, limit] so the title reads complete instead of mid-word truncation.
  const keepSepRe = /^[？?！!]$/u;
  const sepRe = /^[：:——\-—，,？?！!；;、｜|]$/u;
  let best = "";
  let bestLen = 0;
  for (let i = 0; i < Math.min(chars.length, limit); i++) {
    const ch = chars[i];
    if (!sepRe.test(ch)) continue;
    const isDashPair = (ch === "—" && chars[i + 1] === "—");
    const endIdx = keepSepRe.test(ch) ? i + 1 : i;
    if (endIdx > limit) continue;
    const candidate = chars.slice(0, endIdx).join("").replace(/[：:——\-—，,；;、｜|\s]+$/gu, "").trim();
    const candLen = [...candidate].length;
    if (candLen >= 10 && candLen <= limit && candLen > bestLen) {
      best = candidate;
      bestLen = candLen;
    }
    if (isDashPair) i++;
  }
  if (best) return best;

  // Fallback: clean slice within limit, stripping dangling trailing punctuation or hanging function particles.
  let out = chars.slice(0, limit).join("").trim();
  out = out.replace(/[：:——\-—，,；;、｜|\s]+$/gu, "").trim();
  for (let pass = 0; pass < 2; pass++) {
    const trimmed = out.replace(/[的与和及或在把被将给让向从对]+$/u, "").trim();
    if ([...trimmed].length >= 8 && trimmed !== out) out = trimmed;
    else break;
  }
  return [...out].length <= limit ? out : [...out].slice(0, limit).join("");
}

const PUBLIC_CONTACT_400_RE = /(?<!\d)400(?:[-–—\s]?\d{3,4}){2}(?!\d)/gu;
const PUBLIC_CONTACT_MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/gu;
const PUBLIC_CONTACT_CALLOUT_RE = /(?:欢迎|可|请)?(?:拨打|致电|电联|加微|添加微信|微信号?|VX|vx)(?:咨询|联系|热线|电话)?[:：\s]*[A-Za-z0-9_-]{5,24}/gu;

function applyEditorialCriticPass(article, blueprint = null, { timeAnchor = null, maxTitleChars = 0, semanticCriticNotes = null, scrubContacts = false } = {}) {
  const out = { ...article };
  let cleanedCount = 0;
  let temporalReplaced = 0;
  let contactScrubbed = 0;
  let titleClampedInfo = null;
  const titleLimit = Math.floor(Number(maxTitleChars) || 0);
  if (titleLimit > 0 && out.title) {
    const origTitle = str(out.title, 500).replace(/\s+/gu, " ").trim();
    const origLen = [...origTitle].length;
    if (origLen > titleLimit) {
      const clamped = clampTitleToPlatformLimit(origTitle, titleLimit);
      if (clamped && clamped !== origTitle) {
        out.title = clamped;
        titleClampedInfo = { from: origLen, to: [...clamped].length, limit: titleLimit };
      }
    }
  }
  const scrub = (txt) => {
    let raw = str(txt, 10_000);
    if (scrubContacts && raw) {
      const noContacts = raw
        .replace(PUBLIC_CONTACT_CALLOUT_RE, "")
        .replace(PUBLIC_CONTACT_400_RE, "")
        .replace(PUBLIC_CONTACT_MOBILE_RE, "")
        .replace(/([，,；;]\s*){2,}/gu, "，")
        .replace(/(?:全国咨询热线|咨询热线|联系电话|咨询电话)[:：\s]*(?=[，,。；;、]|$)/gu, "")
        .replace(/[，,；;]\s*(?=[。！？]|$)/gu, "")
        .trim();
      if (noContacts !== raw) {
        contactScrubbed += 1;
        raw = noContacts;
      }
    }
    let next = raw
      .replace(AI_SLOP_OPENER_RE, "")
      .replace(META_SOURCE_PREFIX_RE, "")
      .replace(INLINE_META_ATTR_RE, "")
      .replace(BUREAUCRATIC_TODO_CLAUSE_RE, "")
      .replace(NITPICKY_TODO_RE, "")
      .replace(/([。！？])([，,；;]+)/gu, "$1")
      .trim();
    // Demote slogan-like "==不是...而是...==" highlights back to plain text.
    const nextUnmarked = next.replace(/==(不是[^=]{2,20}而是[^=]{2,20})==/gu, "$1");
    if (nextUnmarked !== next) {
      cleanedCount++;
      next = nextUnmarked;
    }
    if (next && next !== raw) {
      if (nextUnmarked === raw.replace(AI_SLOP_OPENER_RE, "").replace(META_SOURCE_PREFIX_RE, "").trim()) cleanedCount++;
      raw = next;
    }
    if (timeAnchor) {
      const tm = scrubStaleMonthsInText(raw, timeAnchor);
      if (tm.replaced > 0) {
        temporalReplaced += tm.replaced;
        raw = tm.text;
      }
    }
    return raw;
  };
  if (out.updatedLabel && timeAnchor) {
    const curY = Number(timeAnchor.currentYear) || Number(timeAnchor.year) || new Date().getFullYear();
    const curM = Number(timeAnchor.currentMonth) || Number(timeAnchor.month) || (new Date().getMonth() + 1);
    const labelMatch = String(out.updatedLabel).match(/(\d{4})\s*年\s*(\d{1,2})\s*月/u);
    if (labelMatch) {
      const ly = Number(labelMatch[1]);
      const lm = Number(labelMatch[2]);
      if (ly !== curY || lm !== curM) {
        const oldLabel = String(out.updatedLabel).trim();
        out.updatedLabel = "";
        if (typeof out.body === "string" && oldLabel && out.body.startsWith(oldLabel)) {
          out.body = out.body.slice(oldLabel.length).replace(/^\s+/u, "");
        }
        temporalReplaced += 1;
      }
    }
  }
  if (out.summary) out.summary = scrub(out.summary);
  const knownCaptions = collectKnownCaptions(out);
  const splitLongParagraphs = (paragraphs = []) => {
    const res = [];
    for (const raw of paragraphs) {
      const p = String(raw || "").trim();
      if (!p) continue;
      if ([...p].length > 130 && p.includes("。")) {
        const mid = p.length / 2;
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 16; i < p.length - 16; i++) {
          if (p[i] === "。") {
            const dist = Math.abs(i - mid);
            if (dist < bestDist) {
              bestDist = dist;
              bestIdx = i;
            }
          }
        }
        if (bestIdx > 0) {
          const left = p.slice(0, bestIdx + 1).trim();
          const right = p.slice(bestIdx + 1).trim();
          if (left && right) {
            res.push(left, right);
            continue;
          }
        }
      }
      res.push(p);
    }
    return res;
  };
  if (Array.isArray(out.sections)) {
    out.sections = out.sections.map((sec) => ({
      ...sec,
      paragraphs: splitLongParagraphs(cleanDirectorNotesFromParagraphs((sec.paragraphs || []).map((p) => scrub(p)).filter(Boolean), knownCaptions)),
      bullets: (sec.bullets || []).map((b) => scrub(b)).filter(Boolean)
    }));
  }
  if (Array.isArray(out.faq)) {
    out.faq = out.faq.map((f) => ({
      ...f,
      q: scrub(f?.q || ""),
      a: scrub(f?.a || "")
    })).filter((f) => f.q && f.a);
  }
  if (scrubContacts && out.table && Array.isArray(out.table.rows)) {
    out.table = {
      ...out.table,
      caption: out.table.caption ? scrub(out.table.caption) : out.table.caption,
      headers: Array.isArray(out.table.headers) ? out.table.headers.map((h) => scrub(h)) : out.table.headers,
      rows: out.table.rows.map((row) => Array.isArray(row) ? row.map((cell) => scrub(cell)) : row)
    };
  }

  if (blueprint && typeof blueprint === "object") {
    // Visual Planning Lock: preserve Visual Director's grounded photos, captions, table & chart when Stage 2 omits or shortens them.
    if (Array.isArray(blueprint.selectedPhotos) && blueprint.selectedPhotos.length) {
      const bpById = new Map(blueprint.selectedPhotos.filter((s) => s?.refId).map((s) => [s.refId, s]));
      if (!Array.isArray(out.selectedPhotos) || !out.selectedPhotos.length) {
        out.selectedPhotos = blueprint.selectedPhotos;
      } else {
        out.selectedPhotos = out.selectedPhotos.map((sel) => {
          const bp = bpById.get(sel?.refId);
          if (!bp) return sel;
          const cap = str(sel.caption, 140);
          return {
            ...sel,
            caption: cap.length >= 8 ? cap : (str(bp.caption, 140) || cap)
          };
        });
      }
    }
    if ((!out.table || !out.table.rows?.length) && blueprint.table?.rows?.length) {
      out.table = blueprint.table;
    }
    if ((!Array.isArray(out.charts) || !out.charts.length) && Array.isArray(blueprint.charts) && blueprint.charts.length) {
      out.charts = blueprint.charts;
    }
  }
  if (timeAnchor && Array.isArray(out.selectedPhotos)) {
    out.selectedPhotos = out.selectedPhotos.map((sel) => {
      if (!sel?.caption) return sel;
      const tm = scrubStaleMonthsInText(sel.caption, timeAnchor);
      if (tm.replaced > 0) temporalReplaced += tm.replaced;
      return { ...sel, caption: tm.text };
    });
  }

  const criticParts = [];
  if (contactScrubbed > 0) {
    criticParts.push("公域风控：已自动拦截并移除联系方式，防止触发平台硬广限流");
  }
  if (Array.isArray(semanticCriticNotes) && semanticCriticNotes.length) {
    for (const note of semanticCriticNotes) {
      const cleanNote = withoutPromptTokens(str(note, 140));
      if (cleanNote && criticParts.length < 5) criticParts.push(cleanNote);
    }
  }
  if (titleClampedInfo) {
    criticParts.push(`标题规范：已将标题从 ${titleClampedInfo.from} 字收短至 ${titleClampedInfo.to} 字（平台上限 ${titleClampedInfo.limit} 字）`);
  }
  if (blueprint) {
    criticParts.push("策略总编：差异化立论与适用边界已锁定");
    criticParts.push("视觉导演：原图/视频帧纪实图注与结构图已锁定");
  }
  criticParts.push(
    cleanedCount > 0
      ? `审校主编：已清洗 ${cleanedCount} 处套话/元标签/对偶飘红`
      : "审校主编：已完成套话与元标签正则检查（未命中黑名单）"
  );
  if (timeAnchor) {
    criticParts.push(
      temporalReplaced > 0
        ? `时间核验：已修正 ${temporalReplaced} 处过期月份（锚定 ${timeAnchor.capturedDate}）`
        : `时间核验：未发现过期旧月份（锚定 ${timeAnchor.capturedDate}）`
    );
  }
  const expertReview = {
    plannerThesis: blueprint ? str(blueprint.angleThesis, 140) : "",
    fitFor: blueprint ? str(blueprint.fitFor, 120) : "",
    notFitFor: blueprint ? str(blueprint.notFitFor, 120) : "",
    visualStrategy: blueprint ? str(blueprint.visualStrategy, 140) : "",
    criticChecks: criticParts
  };
  const aiSceneSupplements = Array.isArray(blueprint?.aiSceneSupplements)
    ? blueprint.aiSceneSupplements
      .filter((s) => s && typeof s.sceneHint === "string" && s.sceneHint.trim().length >= 8)
      .slice(0, 2)
      .map((s) => ({
        afterSection: Math.max(0, Math.min(3, Math.round(Number(s.afterSection) || 1))),
        sceneHint: withoutPromptTokens(str(s.sceneHint, 360)),
        caption: withoutPromptTokens(str(s.caption, 80))
      }))
    : [];

  return { ...out, aiSceneSupplements, expertReview };
}

const B2B_DOMAIN_KEYWORDS = [
  "定制", "安装", "施工", "设计", "生产", "厂家", "门店", "方案", "交付", "报价",
  "无人机", "高空", "幕墙", "洗地机", "扫地机", "清扫车", "驾驶式", "手推式",
  "机器人", "实训", "展训", "培训", "拆解", "维修", "维保", "售后", "租赁",
  "短视频", "获客", "拍摄", "剪辑", "探厂", "展厅",
  "商场", "商超", "物业", "车库", "地库", "工厂", "车间", "保洁", "酒店", "医院"
];
const CJK_STOP_BIGRAMS = new Set(["怎么", "如何", "哪家", "哪个", "什么", "合适", "比较", "有没", "没有", "请问", "想给", "选一", "一台", "多少", "可以", "应该", "到底", "为什么"]);

function extractChineseSearchTerms(text) {
  const raw = String(text || "");
  const domainTerms = B2B_DOMAIN_KEYWORDS.filter((kw) => raw.includes(kw));
  const bigrams = new Set();
  const cjkRuns = raw.match(/[\u4e00-\u9fa5]{2,}/gu) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i <= run.length - 2; i++) {
      const bg = run.slice(i, i + 2);
      if (!CJK_STOP_BIGRAMS.has(bg)) bigrams.add(bg);
    }
  }
  const alphaTokens = raw.split(/[\s,，、？?！!]+/u).filter((t) => /^[A-Za-z0-9._-]{2,}$/u.test(t));
  return { domainTerms, bigrams: [...bigrams].slice(0, 18), alphaTokens };
}

/* ---------- 5 Consulting-Grade McKinsey / BCG Vector SVG Chart Renderers ---------- */

function renderBarCompareSvg(chart) {
  if (!chart || !Array.isArray(chart.bars) || chart.bars.length < 2) return "";
  const maxVal = Math.max(...chart.bars.map((b) => b.value), 1);
  const rowH = 52;
  const topH = chart.subtitle ? 86 : 64;
  const bottomH = chart.sourceNote ? 42 : 22;
  const height = topH + chart.bars.length * rowH + bottomH;
  const labelW = 200, barMaxW = 390;

  const rowsSvg = chart.bars.map((bar, i) => {
    const y = topH + i * rowH;
    const w = Math.max(12, Math.round((bar.value / maxVal) * barMaxW));
    const fill = bar.highlight || i === chart.bars.length - 1 ? "#1d4ed8" : "#94a3b8";
    const valText = `${bar.value}${bar.unit || ""}`;
    return [
      `<text x="32" y="${y + 26}" font-size="14.5" font-weight="600" fill="#1e293b">${escapeXml(bar.label)}</text>`,
      `<rect x="${32 + labelW}" y="${y + 6}" width="${barMaxW}" height="30" rx="4" fill="#f1f5f9"/>`,
      `<rect x="${32 + labelW}" y="${y + 6}" width="${w}" height="30" rx="4" fill="${fill}"/>`,
      `<text x="${32 + labelW + w + 10}" y="${y + 27}" font-size="14.5" font-weight="700" fill="${bar.highlight ? "#1e3a8a" : "#334155"}">${escapeXml(valText)}</text>`
    ].join("");
  }).join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 ${height}" width="760" height="${height}" style="font-family:'Microsoft YaHei','PingFang SC',sans-serif;background:#ffffff">`,
    `<rect x="0.5" y="0.5" width="759" height="${height - 1}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
    `<text x="32" y="38" font-size="18.5" font-weight="700" fill="#0f172a">${escapeXml(chart.title)}</text>`,
    chart.subtitle ? `<text x="32" y="62" font-size="13" fill="#64748b">${escapeXml(chart.subtitle)}</text>` : "",
    rowsSvg,
    chart.sourceNote ? `<line x1="32" y1="${height - 32}" x2="728" y2="${height - 32}" stroke="#f1f5f9"/><text x="32" y="${height - 13}" font-size="12" fill="#64748b">${escapeXml(chart.sourceNote)}</text>` : "",
    `</svg>`
  ].join("");
}

function renderProcessFlowSvg(chart) {
  if (!chart || !Array.isArray(chart.steps) || chart.steps.length < 2) return "";
  const steps = chart.steps.slice(0, 5);
  const width = 820;
  const topY = chart.subtitle ? 88 : 66;
  const gap = 14;
  const padX = 28;
  const cardW = Math.floor((width - padX * 2 - gap * (steps.length - 1)) / steps.length);
  const cardH = 168;
  const height = topY + cardH + 30;
  const maxTitleChars = Math.max(6, Math.floor((cardW - 24) / 14.5));
  const maxDetailChars = Math.max(8, Math.floor((cardW - 24) / 12.5));

  const cards = steps.map((step, i) => {
    const x = padX + i * (cardW + gap);
    const isLast = i === steps.length - 1;
    const badgeFill = isLast ? "#1d4ed8" : "#334155";
    const borderStroke = isLast ? "#93c5fd" : "#cbd5e1";
    const bgFill = isLast ? "#eff6ff" : "#f8fafc";
    const tLines = wrapTextLines(step.title, maxTitleChars, 2);
    const dLines = wrapTextLines(step.detail, maxDetailChars, 3);
    const arrow = i < steps.length - 1
      ? `<path d="M${x + cardW + 2} ${topY + cardH / 2} L${x + cardW + gap - 3} ${topY + cardH / 2} M${x + cardW + gap - 7} ${topY + cardH / 2 - 4} L${x + cardW + gap - 2} ${topY + cardH / 2} L${x + cardW + gap - 7} ${topY + cardH / 2 + 4}" stroke="#64748b" stroke-width="1.8" fill="none" stroke-linecap="round"/>`
      : "";
    return [
      `<rect x="${x}" y="${topY}" width="${cardW}" height="${cardH}" rx="10" fill="${bgFill}" stroke="${borderStroke}"/>`,
      `<rect x="${x + 12}" y="${topY + 14}" width="54" height="22" rx="4" fill="${badgeFill}"/>`,
      `<text x="${x + 39}" y="${topY + 29}" font-size="11.5" font-weight="700" fill="#ffffff" text-anchor="middle">STEP ${i + 1}</text>`,
      tLines.map((l, li) => `<text x="${x + 12}" y="${topY + 60 + li * 20}" font-size="14" font-weight="700" fill="#0f172a">${escapeXml(l)}</text>`).join(""),
      dLines.map((l, li) => `<text x="${x + 12}" y="${topY + 104 + li * 18}" font-size="12" fill="#475569">${escapeXml(l)}</text>`).join(""),
      arrow
    ].join("");
  }).join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family:'Microsoft YaHei','PingFang SC',sans-serif;background:#ffffff">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
    `<text x="${padX}" y="38" font-size="18.5" font-weight="700" fill="#0f172a">${escapeXml(chart.title)}</text>`,
    chart.subtitle ? `<text x="${padX}" y="62" font-size="13" fill="#64748b">${escapeXml(chart.subtitle)}</text>` : "",
    cards,
    `</svg>`
  ].join("");
}

function renderArchitectureBentoSvg(chart) {
  if (!chart || !Array.isArray(chart.modules) || chart.modules.length < 2) return "";
  const mods = chart.modules.slice(0, 4);
  const width = 820, padX = 28, gap = 16;
  const topY = chart.subtitle ? 86 : 64;
  const cols = mods.length === 3 ? 3 : 2;
  const rows = Math.ceil(mods.length / cols);
  const cardW = Math.floor((width - padX * 2 - gap * (cols - 1)) / cols);
  const cardH = 148;
  const height = topY + rows * cardH + (rows - 1) * gap + 28;
  const maxPointChars = Math.max(10, Math.floor((cardW - 36) / 13));

  const boxes = mods.map((mod, idx) => {
    const col = idx % cols, row = Math.floor(idx / cols);
    const x = padX + col * (cardW + gap);
    const y = topY + row * (cardH + gap);
    const accent = idx === 0 ? "#1d4ed8" : "#475569";
    const pts = mod.points.slice(0, 3).map((pt, pi) => {
      const line = wrapTextLines(pt, maxPointChars, 1)[0] || "";
      return `<circle cx="${x + 18}" cy="${y + 78 + pi * 23}" r="3" fill="${accent}"/><text x="${x + 28}" y="${y + 82 + pi * 23}" font-size="12.5" fill="#334155">${escapeXml(line)}</text>`;
    }).join("");
    return [
      `<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="10" fill="#f8fafc" stroke="#cbd5e1"/>`,
      `<text x="${x + 16}" y="${y + 26}" font-size="11.5" font-weight="700" fill="${accent}">${escapeXml(mod.tag)}</text>`,
      `<text x="${x + 16}" y="${y + 50}" font-size="15.5" font-weight="700" fill="#0f172a">${escapeXml(str(mod.title, Math.floor((cardW - 28) / 15)))}</text>`,
      `<line x1="${x + 16}" y1="${y + 60}" x2="${x + cardW - 16}" y2="${y + 60}" stroke="#e2e8f0"/>`,
      pts
    ].join("");
  }).join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family:'Microsoft YaHei','PingFang SC',sans-serif;background:#ffffff">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
    `<text x="${padX}" y="38" font-size="18.5" font-weight="700" fill="#0f172a">${escapeXml(chart.title)}</text>`,
    chart.subtitle ? `<text x="${padX}" y="62" font-size="13" fill="#64748b">${escapeXml(chart.subtitle)}</text>` : "",
    boxes,
    `</svg>`
  ].join("");
}

function renderDecisionTreeSvg(chart) {
  if (!chart || !Array.isArray(chart.branches) || chart.branches.length < 2) return "";
  const branches = chart.branches.slice(0, 5);
  const width = 820, padX = 28, topY = chart.subtitle ? 86 : 64;
  const rowH = 68, gapY = 12;
  const height = topY + branches.length * (rowH + gapY) + 18;

  const items = branches.map((b, i) => {
    const y = topY + i * (rowH + gapY);
    const condLines = wrapTextLines(b.condition, 16, 2);
    const recLine = wrapTextLines(b.recommendation, 24, 1)[0] || "";
    const reasonLine = wrapTextLines(b.reason, 30, 1)[0] || "";
    return [
      `<rect x="${padX}" y="${y}" width="250" height="${rowH}" rx="8" fill="#f1f5f9" stroke="#cbd5e1"/>`,
      condLines.map((l, li) => `<text x="${padX + 14}" y="${y + (condLines.length === 1 ? 39 : 28 + li * 20)}" font-size="13.5" font-weight="700" fill="#1e293b">${escapeXml(l)}</text>`).join(""),
      `<path d="M${padX + 258} ${y + rowH / 2} L${padX + 298} ${y + rowH / 2} M${padX + 292} ${y + rowH / 2 - 5} L${padX + 299} ${y + rowH / 2} L${padX + 292} ${y + rowH / 2 + 5}" stroke="#1d4ed8" stroke-width="2" fill="none" stroke-linecap="round"/>`,
      `<rect x="${padX + 308}" y="${y}" width="${width - padX * 2 - 308}" height="${rowH}" rx="8" fill="#eff6ff" stroke="#93c5fd"/>`,
      `<text x="${padX + 324}" y="${y + (reasonLine ? 29 : 39)}" font-size="14" font-weight="700" fill="#1e3a8a">${escapeXml(recLine)}</text>`,
      reasonLine ? `<text x="${padX + 324}" y="${y + 51}" font-size="12.5" fill="#475569">${escapeXml(reasonLine)}</text>` : ""
    ].join("");
  }).join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family:'Microsoft YaHei','PingFang SC',sans-serif;background:#ffffff">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="#ffffff" stroke="#e2e8f0"/>`,
    `<text x="${padX}" y="38" font-size="18.5" font-weight="700" fill="#0f172a">${escapeXml(chart.title)}</text>`,
    chart.subtitle ? `<text x="${padX}" y="62" font-size="13" fill="#64748b">${escapeXml(chart.subtitle)}</text>` : "",
    items,
    `</svg>`
  ].join("");
}

function renderChartSvg(chart) {
  if (!chart || typeof chart !== "object") return "";
  if (chart.kind === "process_flow") return renderProcessFlowSvg(chart);
  if (chart.kind === "architecture_bento") return renderArchitectureBentoSvg(chart);
  if (chart.kind === "decision_tree") return renderDecisionTreeSvg(chart);
  return renderBarCompareSvg(chart);
}

// Consulting-grade comparison matrix SVG card (paired with semantic HTML <table>).
function renderTableSvg(table, fallbackTitle = "核心方案对比一览") {
  if (!table || !Array.isArray(table.headers) || table.headers.length < 2 || !Array.isArray(table.rows) || !table.rows.length) return "";
  const cols = table.headers.length;
  const width = 820;
  const padX = 24;
  const innerW = width - padX * 2;
  // Weighted column widths based on max text length so short columns stay tight and long columns breathe.
  const rawWeights = table.headers.map((h, cIdx) => {
    const maxLen = Math.max(String(h || "").length, ...table.rows.map((r) => String(r[cIdx] || "").length));
    return Math.max(4, Math.min(28, maxLen));
  });
  const totalW = rawWeights.reduce((s, w) => s + w, 0) || 1;
  const colWidths = rawWeights.map((w) => {
    const pct = Math.max(0.15, Math.min(0.38, w / totalW));
    return pct;
  });
  const normPct = colWidths.reduce((s, p) => s + p, 0) || 1;
  const colPx = colWidths.map((p) => Math.floor((p / normPct) * innerW));
  const colX = [];
  let accX = padX;
  for (let i = 0; i < cols; i++) {
    colX.push(accX);
    accX += colPx[i];
  }
  const colMaxChars = colPx.map((cw) => Math.max(5, Math.floor((cw - 20) / 13.5)));
  const title = table.caption || fallbackTitle;
  const topY = 64;
  const headerH = 42;
  const highlightIdx = Number.isInteger(table.highlightRow) ? table.highlightRow : -1;

  let curY = topY + headerH;
  const rowRender = table.rows.map((row, rIdx) => {
    const wrapped = table.headers.map((_, cIdx) => wrapTextLines(row[cIdx] || "", colMaxChars[cIdx], 3));
    const maxLines = Math.max(1, ...wrapped.map((l) => l.length));
    const rowH = maxLines * 20 + 20;
    const y = curY;
    curY += rowH;
    const isHighlight = rIdx === highlightIdx;
    const bg = isHighlight ? "#eff6ff" : (rIdx % 2 === 1 ? "#f8fafc" : "#ffffff");
    const cells = wrapped.map((lines, cIdx) => lines.map((line, lIdx) => (
      `<text x="${colX[cIdx] + 12}" y="${y + 24 + lIdx * 20}" font-size="13" font-weight="${cIdx === 0 || isHighlight ? "600" : "400"}" fill="${isHighlight ? "#1e3a8a" : "#334155"}">${escapeXml(line)}</text>`
    )).join("")).join("");
    return `<rect x="${padX}" y="${y}" width="${innerW}" height="${rowH}" fill="${bg}"/><line x1="${padX}" y1="${y + rowH}" x2="${width - padX}" y2="${y + rowH}" stroke="#e2e8f0"/>${cells}`;
  }).join("");

  const height = curY + 24;
  const headerCells = table.headers.map((h, cIdx) => (
    `<text x="${colX[cIdx] + 12}" y="${topY + 26}" font-size="13.5" font-weight="700" fill="#0f172a">${escapeXml(str(h, colMaxChars[cIdx] + 2))}</text>`
  )).join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family:'Microsoft YaHei','PingFang SC',sans-serif;background:#ffffff">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="#ffffff" stroke="#cbd5e1"/>`,
    `<text x="${padX}" y="38" font-size="18" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`,
    `<rect x="${padX}" y="${topY}" width="${innerW}" height="${headerH}" rx="4" fill="#f1f5f9"/>`,
    headerCells,
    rowRender,
    `</svg>`
  ].join("");
}

const svgToDataUrl = (svg) => (svg ? `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}` : "");

// Platforms with native HTML table support in their rich-text editor.
// Baijiahao strips <table>/<tr>/<td> tags into disconnected vertical <p> paragraphs, so use table_card PNG or bullets instead.
const NATIVE_TABLE_PLATFORMS = new Set(["toutiao"]);

function simpleHashIdx(key, mod) {
  const s = String(key || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return mod > 0 ? (h >>> 0) % mod : 0;
}

function scoreSlotToSection(slotText, secText) {
  const slotTerms = extractChineseSearchTerms(slotText);
  const secStr = String(secText || "");
  let score = 0;
  for (const kw of slotTerms.domainTerms) {
    if (secStr.includes(kw)) score += 4;
  }
  for (const bg of slotTerms.bigrams) {
    if (secStr.includes(bg)) score += 1.5;
  }
  return score;
}

// Text-matched + anti-clump visual placement across sections and paragraph breaks so visuals never pile back-to-back.
function planArticleVisualLayout(norm, { supportsTable = true, hasValidTableCard = false, resolveAssetText = null } = {}) {
  const inlineSlots = (norm.mediaSlots || []).filter((s) => s.role !== "hero" && !(norm.table && supportsTable && s.kind === "table_card"));
  const sections = Array.isArray(norm.sections) ? norm.sections : [];
  const sectionCount = sections.length;
  if (!sectionCount) {
    return {
      tableSection: 0,
      bySection: new Map([[0, inlineSlots.map((slot) => ({ slot, midSection: false }))]])
    };
  }
  const emitsTable = Boolean(norm.table && (supportsTable || !hasValidTableCard));
  const tableSection = emitsTable ? (sectionCount >= 3 ? 1 : 0) : -1;
  const occupancy = Array.from({ length: sectionCount }, (_, i) => (i === tableSection ? 1 : 0));
  const assigned = new Map();
  for (let i = 0; i < sectionCount; i++) assigned.set(i, []);

  const secTexts = sections.map((sec) => `${sec.heading || ""} ${(sec.paragraphs || []).join(" ")} ${(sec.bullets || []).join(" ")}`);
  const scored = inlineSlots.map((slot, origIdx) => {
    const extra = typeof resolveAssetText === "function" ? String(resolveAssetText(slot.assetId) || "") : "";
    const text = [slot.caption, slot.takeaway, extra].filter(Boolean).join(" ");
    const scores = secTexts.map((st) => scoreSlotToSection(text, st));
    const bestScore = Math.max(0, ...scores);
    return { slot, origIdx, scores, bestScore };
  });

  const placeIn = (secIdx, slot) => {
    assigned.get(secIdx).push(slot);
    occupancy[secIdx] += 1;
  };

  // Pass 1: slots with clear text relevance (strongest matches first).
  const matched = scored.filter((x) => x.bestScore > 0).sort((a, b) => b.bestScore - a.bestScore || a.origIdx - b.origIdx);
  for (const item of matched) {
    const minOcc = Math.min(...occupancy);
    const bestSec = item.scores.indexOf(item.bestScore);
    if (occupancy[bestSec] === minOcc || occupancy[bestSec] === 0) {
      placeIn(bestSec, item.slot);
      continue;
    }
    let pick = -1;
    let pickOcc = Infinity;
    let pickScore = -1;
    for (let i = 0; i < sectionCount; i++) {
      if (item.scores[i] >= item.bestScore * 0.6 && item.scores[i] > 0) {
        if (occupancy[i] < pickOcc || (occupancy[i] === pickOcc && item.scores[i] > pickScore)) {
          pick = i;
          pickOcc = occupancy[i];
          pickScore = item.scores[i];
        }
      }
    }
    if (pick >= 0 && pickOcc <= occupancy[bestSec]) {
      placeIn(pick, item.slot);
    } else {
      const fallbackOrder = Array.from({ length: sectionCount }, (_, i) => i)
        .sort((a, b) => occupancy[a] - occupancy[b] || item.scores[b] - item.scores[a]);
      placeIn(fallbackOrder[0], item.slot);
    }
  }

  // Pass 2: unmatched slots scatter evenly across least-occupied sections.
  const unmatched = scored.filter((x) => x.bestScore <= 0);
  unmatched.forEach((item, idx) => {
    const minOcc = Math.min(...occupancy);
    const tied = [];
    for (let i = 0; i < sectionCount; i++) {
      if (occupancy[i] === minOcc) tied.push(i);
    }
    const pick = tied[simpleHashIdx(`${item.slot.assetId || item.slot.slotId}:${idx}`, tied.length)];
    placeIn(pick, item.slot);
  });

  // Intra-section interleaving: when a section carries >=2 visuals (counting table) and >=2 paragraphs,
  // place the first inline visual mid-section so two visuals never appear back-to-back.
  const bySection = new Map();
  for (let i = 0; i < sectionCount; i++) {
    const list = assigned.get(i) || [];
    const parasLen = (sections[i].paragraphs || []).length;
    const totalHere = list.length + (i === tableSection ? 1 : 0);
    if (totalHere >= 2 && parasLen >= 2 && list.length >= 1) {
      bySection.set(i, list.map((slot, sIdx) => ({ slot, midSection: sIdx === 0 })));
    } else {
      bySection.set(i, list.map((slot) => ({ slot, midSection: false })));
    }
  }
  return { tableSection, bySection };
}

function buildPublishPayload({ article, platform, resolveAssetFile, resolveAssetText = null, strictMedia = false }) {
  const norm = normalizeStructuredArticle(article);
  const supportsTable = NATIVE_TABLE_PLATFORMS.has(platform);
  const blocks = [];
  const plainChunks = [];
  const inlineImages = [];

  const addParagraph = (text, bold = false) => {
    const clean = str(text, 50_000);
    if (!clean) return;
    const plain = stripInlineMarks(clean);
    if (!plain) return;
    blocks.push({ type: "p", html: `<p>${bold ? `<strong>${escapeXml(plain)}</strong>` : formatInlineHtml(clean)}</p>`, text: plain, fallbackText: plain });
    plainChunks.push(plain);
  };
  const addHeading = (text) => {
    const plain = stripInlineMarks(str(text, 100));
    if (!plain) return;
    const html = platform === "baijiahao"
      ? `<h2><strong>${escapeXml(plain)}</strong></h2>`
      : `<h2>${escapeXml(plain)}</h2>`;
    blocks.push({ type: "h2", html, text: plain, fallbackText: plain });
    plainChunks.push(plain);
  };
  const seenInlineAssets = new Set();
  const addImageSlot = (slot) => {
    if (!slot?.assetId || seenInlineAssets.has(slot.assetId)) return;
    const file = typeof resolveAssetFile === "function" ? resolveAssetFile(slot.assetId) : "";
    if (!file || !fs.existsSync(file)) {
      if (strictMedia) throw fail("GEO_MEDIA_MISSING", "这篇文章绑定的配图文件已不在本地缓存中，请先打开文章核对配图并重新确认。");
      return;
    }
    seenInlineAssets.add(slot.assetId);
    const isChart = Boolean(slot.kind === "chart" || slot.kind === "table_card" || /^(?:chart|table_card)_/i.test(String(slot.assetId || "")));
    // Text companion above chart for AI engines ("AI cites text, not pixels").
    if (slot.takeaway) addParagraph(`图表要点：${stripInlineMarks(slot.takeaway)}`, true);
    blocks.push({ type: "image", file, assetId: slot.assetId, kind: slot.kind || "", isChart, caption: "" });
    inlineImages.push({ file, assetId: slot.assetId, kind: slot.kind || "", isChart, caption: "" });
  };

  if (norm.summary) {
    const cleanSummary = stripInlineMarks(norm.summary).replace(/^(?:核心结论|直答摘要|直答结论|内容摘要|摘要)[:：]\s*/u, "").trim();
    if (cleanSummary) addParagraph(cleanSummary, false);
  }

  const heroSlots = norm.mediaSlots.filter((s) => s.role === "hero");
  for (const slot of heroSlots) addImageSlot(slot);

  const hasValidTableCard = norm.mediaSlots.some((s) => {
    if (s.kind !== "table_card" || !s.assetId) return false;
    const f = typeof resolveAssetFile === "function" ? resolveAssetFile(s.assetId) : "";
    return Boolean(f && fs.existsSync(f));
  });

  const layout = planArticleVisualLayout(norm, { supportsTable, hasValidTableCard, resolveAssetText });
  const inlineBySection = layout.bySection;

  let tableEmitted = false;
  const emitTable = () => {
    if (tableEmitted || !norm.table) return;
    tableEmitted = true;
    if (!supportsTable && hasValidTableCard) return;
    if (norm.table.caption) addParagraph(norm.table.caption, true);
    if (supportsTable) {
      const ths = norm.table.headers.map((h) => `<th><p>${escapeXml(stripInlineMarks(h))}</p></th>`).join("");
      const trs = norm.table.rows.map((row) => `<tr>${row.map((cell) => `<td><p>${formatInlineHtml(cell)}</p></td>`).join("")}</tr>`).join("");
      const tableText = [
        norm.table.headers.map(stripInlineMarks).join(""),
        ...norm.table.rows.map((row) => row.map(stripInlineMarks).join(""))
      ].join("");
      const readableFallback = [
        norm.table.headers.map(stripInlineMarks).join("  "),
        ...norm.table.rows.map((row) => row.map(stripInlineMarks).join("  "))
      ].join("\n");
      blocks.push({ type: "table", html: `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`, text: tableText, fallbackText: readableFallback });
      plainChunks.push(tableText);
    } else {
      for (const row of norm.table.rows) {
        const pairs = norm.table.headers.map((h, i) => `${stripInlineMarks(h)}：${stripInlineMarks(row[i] || "-")}`).join("；");
        addParagraph(`• ${pairs}`);
      }
    }
  };

  if (!norm.sections.length) {
    if (!norm.summary && norm.body) {
      for (const line of norm.body.split(/\n+/u).map((l) => l.trim()).filter(Boolean)) addParagraph(line);
    }
    emitTable();
    for (const item of inlineBySection.get(0) || []) addImageSlot(item.slot);
  } else {
    const knownCaptions = collectKnownCaptions(norm);
    norm.sections.forEach((sec, index) => {
      if (sec.heading) addHeading(sec.heading);
      const paras = cleanDirectorNotesFromParagraphs(sec.paragraphs || [], knownCaptions);
      const secSlots = inlineBySection.get(index) || [];
      const midSlots = secSlots.filter((x) => x.midSection);
      const endSlots = secSlots.filter((x) => !x.midSection);
      const hasTableHere = Boolean(norm.table && index === layout.tableSection);
      const midSplitIdx = paras.length >= 2 ? Math.max(0, Math.floor(paras.length / 2) - 1) : -1;
      paras.forEach((p, pIdx) => {
        addParagraph(p);
        if (midSlots.length && pIdx === midSplitIdx) {
          for (const item of midSlots) addImageSlot(item.slot);
        }
      });
      if (midSlots.length && midSplitIdx < 0) {
        for (const item of midSlots) addImageSlot(item.slot);
      }
      for (const b of sec.bullets || []) addParagraph(`• ${stripInlineMarks(b)}`);
      if (hasTableHere) emitTable();
      for (const item of endSlots) addImageSlot(item.slot);
    });
    emitTable();
  }

  if (norm.faq.length) {
    addHeading("常见问题");
    for (const item of norm.faq) {
      addParagraph(`问：${stripInlineMarks(item.q)}`, true);
      addParagraph(`答：${stripInlineMarks(item.a)}`);
    }
  }

  // Use real photos / AI scene images for feed covers; never mix vector flowcharts/tables into photo covers
  // (Toutiao rejects short vector charts as "图片尺寸过小" and text charts kill feed click-through rate).
  // Put slot_hero first so rotated hero covers always lead single-image and 3-image feed cards.
  const photoSlotsForCover = norm.mediaSlots
    .filter((s) => s.kind === "library" || s.kind === "ai")
    .sort((a, b) => (b.role === "hero" ? 1 : 0) - (a.role === "hero" ? 1 : 0));
  const orderedForCover = photoSlotsForCover.length > 0
    ? photoSlotsForCover
    : norm.mediaSlots.filter((s) => s.kind === "chart" || s.kind === "table_card");
  const uniqueCoverFiles = [];
  const seenFiles = new Set();
  for (const slot of orderedForCover) {
    const f = typeof resolveAssetFile === "function" ? resolveAssetFile(slot.assetId) : "";
    if (f && fs.existsSync(f) && !seenFiles.has(f)) {
      seenFiles.add(f);
      uniqueCoverFiles.push(f);
    }
  }
  let coverFiles = [];
  if (norm.coverMode === "none") coverFiles = [];
  else if (norm.coverMode === "single") coverFiles = uniqueCoverFiles.slice(0, 1);
  else coverFiles = uniqueCoverFiles.length >= 3 ? uniqueCoverFiles.slice(0, 3) : uniqueCoverFiles.slice(0, 1);

  return {
    blocks,
    html: blocks.filter((b) => b.html).map((b) => b.html).join(""),
    expectedPlainText: plainChunks.join("\n"),
    inlineImages,
    coverFiles,
    refreshCoverFingerprints: photoSlotsForCover.length > 0,
    coverVariantSeed: `${norm.title || ""}:${orderedForCover.map((s) => s.assetId).join(",")}`
  };
}

function extractFolderTags(folderPath, rootDir) {
  const rel = rootDir ? path.relative(rootDir, folderPath) : path.basename(folderPath);
  const parts = [rootDir ? path.basename(rootDir) : "", ...rel.split(path.sep), path.basename(folderPath, path.extname(folderPath))];
  const tags = [];
  for (const part of parts) {
    const cleaned = String(part || "")
      .replace(/^(?:DJI|IMG|VID|DSC)[_-]?\d+.*$/iu, "")
      .replace(/^\d{4}[-_.]?\d{1,2}[-_.]?\d{1,2}$/u, "")
      .replace(/^\d+[_-]\d+.*$/u, "")
      .trim();
    if (cleaned && cleaned.length >= 2 && cleaned.length <= 28 && !SENSITIVE_NAME.test(cleaned)) tags.push(cleaned);
  }
  const uniq = [...new Set(tags)];
  return uniq.length <= 5 ? uniq : [uniq[0], ...uniq.slice(-4)];
}

function runFfmpeg(ffmpegPath, args, run = execFile, timeout = 25_000) {
  return new Promise((resolve, reject) => {
    run(ffmpegPath, args, { windowsHide: true, timeout }, (error, stdout, stderr) => (error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
  });
}

async function runWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const results = new Array(list.length);
  let cursor = 0;
  const count = Math.max(1, Math.min(limit || 4, list.length));
  await Promise.all(Array.from({ length: count }, async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await worker(list[idx], idx);
    }
  }));
  return results;
}

async function probeVideoMeta(ffmpegPath, fullPath, run = execFile) {
  return new Promise((resolve) => {
    try {
      run(ffmpegPath, ["-v", "info", "-i", fullPath], { windowsHide: true, timeout: 4500 }, (_error, stdout, stderr) => {
        const text = `${stderr || ""}\n${stdout || ""}`;
        const m = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/u);
        const dur = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
        const ct = text.match(/creation_time\s*:\s*(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/iu);
        resolve({
          durationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
          creationTime: ct ? ct[1].replace(" ", "T") : ""
        });
      });
    } catch { resolve({ durationSec: 0, creationTime: "" }); }
  });
}

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return "";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "";
}

function downloadPublicImage(url, maxBytes = MAX_AI_DOWNLOAD_BYTES, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 3) return reject(fail("GEO_AI_IMAGE_REDIRECTS", "生图下载地址跳转过多。"));
    let safeHref;
    try { safeHref = remoteUrl(url); }
    catch { return reject(fail("GEO_AI_IMAGE_URL_INVALID", "生图返回的地址不受支持或非安全公网 HTTPS 地址。")); }
    const parsed = new URL(safeHref);
    const req = https.get(parsed, { timeout: 30_000, lookup: (host, opts, cb) => safeLookup(host, opts, cb) }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let nextHref;
        try { nextHref = remoteUrl(new URL(res.headers.location, parsed).href); }
        catch { return reject(fail("GEO_AI_IMAGE_URL_INVALID", "生图跳转地址不安全。")); }
        return resolve(downloadPublicImage(nextHref, maxBytes, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(fail("GEO_AI_IMAGE_DOWNLOAD_FAILED", `生图结果下载失败（HTTP ${res.statusCode}）。`));
      }
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total > maxBytes) { req.destroy(fail("GEO_AI_IMAGE_TOO_LARGE", "生图文件过大。")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        const mime = detectImageMime(buffer);
        if (!mime) return reject(fail("GEO_AI_IMAGE_CORRUPT", "下载的生图文件格式无效。"));
        resolve({ buffer, mime });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(fail("GEO_AI_IMAGE_TIMEOUT", "下载生图结果超时。")));
    req.on("error", reject);
  });
}

const WINNER_PAGE_BLOCK_RE = /验证码|安全验证|拖动滑块|完成验证|环境异常|访问过于频繁|cf-turnstile|g-recaptcha|hcaptcha/iu;
const WINNER_CHROME_HEADING_RE = /^(?:评论|登录|注册|推荐阅读|热门|相关推荐|广告|免责声明|版权声明|下载|首页|关注)/u;

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : " ";
    });
}

function inspectWinnerPageHtml(html, { title = "", isMine = false } = {}) {
  const cleanTitle = withoutPromptTokens(str(title, 160));
  const rawHtml = String(html || "");
  const bodyHtml = rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ");
  const strippedText = withoutPromptTokens(decodeHtmlEntities(bodyHtml.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());

  const gated = !rawHtml || (WINNER_PAGE_BLOCK_RE.test(strippedText) && strippedText.length < 400) || strippedText.length < 80;
  if (gated) {
    return {
      blocked: !isMine,
      hasTable: false,
      hasQuestionHeadings: /[？?]|怎么|如何|哪|多少|为什么|值不值/u.test(cleanTitle),
      hasNumbers: /\d+\s*(?:元|万|千|天|小时|平|㎡|%|款|台|年)/u.test(cleanTitle),
      hasLocalProof: /展厅|实操|现场|实测|试机/u.test(cleanTitle),
      hasFaq: false,
      imgCount: 0,
      headings: [],
      excerpt: "",
      tags: isMine ? ["你的文章 ✓"] : ["网页受限·仅标题"],
      opp: isMine ? "咱们自己的文章已被 AI 选为参考来源。" : "目标网页需登录或访问受限，仅参考标题切入点，未编造正文。",
      gap: isMine ? "可改写成其他平台偏好文风继续扩占其余 AI。" : "围绕该痛点直接补齐 3 列对比表、真机实拍与明确结论超车。"
    };
  }

  const sampleText = `${cleanTitle} ${strippedText.slice(0, 4000)}`;
  const hasTable = /<table[\s>]/i.test(bodyHtml) || /\|[^\n]+\|[^\n]+\n\s*\|[\s:-]+\|/u.test(strippedText);
  const headings = [];
  const seenH = new Set();
  for (const m of bodyHtml.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi)) {
    const hText = withoutPromptTokens(decodeHtmlEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (hText.length < 4 || hText.length > 42) continue;
    if (WINNER_CHROME_HEADING_RE.test(hText) || seenH.has(hText)) continue;
    seenH.add(hText);
    headings.push(hText);
    if (headings.length >= 5) break;
  }
  const questionHeadings = headings.filter((h) => /[？?]|怎么|如何|哪|多少|为什么|值不值|能不能|要不要|区别|对比/u.test(h));
  const hasQuestionHeadings = questionHeadings.length > 0 || /[？?]|怎么|如何|哪|多少|为什么|值不值/u.test(cleanTitle);
  const hasNumbers = /\d+(?:\.\d+)?\s*(?:元|万|千|天|小时|平|㎡|%|款|台|年|个月|倍)/u.test(sampleText);
  const hasLocalProof = /展厅|实操|基地|现场|实测|试机|探厂|车间|地库|商场|园区|物业/u.test(sampleText);
  const hasFaq = /常见问题|FAQ|问[:：][^\n]{3,60}\s*答[:：]/iu.test(strippedText);
  const imgCount = (bodyHtml.match(/<img\b/gi) || []).length;

  const paras = [];
  for (const m of bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
    const pText = withoutPromptTokens(decodeHtmlEntities(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (pText.length >= 20) paras.push(pText);
    if (paras.length >= 2) break;
  }
  const excerpt = str(paras.join(" "), 160);

  const tags = [];
  if (isMine) tags.push("你的文章 ✓");
  if (hasTable) tags.push("含对比表");
  if (hasQuestionHeadings) tags.push("问句小标题");
  if (hasNumbers) tags.push("具体数字账");
  if (imgCount >= 3) tags.push("多图实证");
  if (hasLocalProof) tags.push("现场实证");
  if (hasFaq) tags.push("含FAQ答疑");
  if (!tags.length) tags.push("正文直答");

  const oppParts = [];
  if (hasTable) oppParts.push("带结构化对比表");
  if (hasQuestionHeadings) oppParts.push("用问句小标题直切痛点");
  if (hasNumbers) oppParts.push("给出具体价格/天数/参数");
  if (hasLocalProof) oppParts.push("有现场/实操场景印证");
  const opp = isMine
    ? "咱们自己的文章已被 AI 选为参考来源。"
    : (oppParts.length ? `正文${oppParts.slice(0, 2).join("且")}，方便 AI 直接摘录。` : "结构清晰，直接回答了用户核心疑问。");

  const gapParts = [];
  if (!hasTable) gapParts.push("补一张 3 列对比表");
  if (!hasLocalProof) gapParts.push("补真机实拍与本地展厅实证");
  if (!hasFaq) gapParts.push("末尾补 3~5 组长尾 FAQ");
  if (!hasNumbers) gapParts.push("补具体费用/天数/机型硬指标");
  const gap = isMine
    ? "保持更新，把同套实证改写发去其他缺曝光平台。"
    : (gapParts.length ? `咱们可直接${gapParts.slice(0, 2).join("、")}实现信息量反超。` : "突出咱们多品牌同场实操与售前售后一体优势抢占前排。");

  return {
    blocked: false,
    hasTable,
    hasQuestionHeadings,
    hasNumbers,
    hasLocalProof,
    hasFaq,
    imgCount,
    headings,
    excerpt,
    tags: tags.slice(0, 3),
    opp,
    gap
  };
}

// SSRF-safe public HTTPS HTML fetcher for GEO winner source teardown. Never bypasses CAPTCHAs or login gates.
function fetchPublicWinnerPage(url, { timeoutMs = 5500, maxBytes = 262_144 } = {}, redirects = 0) {
  return new Promise((resolve) => {
    if (redirects > 3) return resolve({ ok: false, status: "blocked", html: "" });
    let safeHref;
    try { safeHref = remoteUrl(url); }
    catch { return resolve({ ok: false, status: "blocked", html: "" }); }
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    let parsed;
    try { parsed = new URL(safeHref); } catch { return done({ ok: false, status: "blocked", html: "" }); }
    const req = https.get(parsed, {
      timeout: timeoutMs,
      lookup: (host, opts, cb) => safeLookup(host, opts, cb),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml"
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let nextHref;
        try { nextHref = remoteUrl(new URL(res.headers.location, parsed).href); }
        catch { return done({ ok: false, status: "blocked", html: "" }); }
        return fetchPublicWinnerPage(nextHref, { timeoutMs, maxBytes }, redirects + 1).then(done);
      }
      const ctype = String(res.headers["content-type"] || "").toLowerCase();
      if (res.statusCode !== 200 || (ctype && /^(?:image|video|audio)\/|application\/(?:pdf|octet-stream|zip)/i.test(ctype))) {
        res.resume();
        return done({ ok: false, status: "blocked", html: "" });
      }
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        if (settled) return;
        const remain = maxBytes - total;
        if (remain > 0) {
          const piece = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
          chunks.push(piece);
          total += piece.length;
        }
        if (total >= maxBytes) {
          const html = Buffer.concat(chunks).toString("utf8");
          try { req.destroy(); } catch {}
          done({ ok: true, status: "ok", html });
        }
      });
      res.on("end", () => done({ ok: true, status: "ok", html: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => done({ ok: false, status: "blocked", html: "" }));
    });
    req.on("timeout", () => { try { req.destroy(); } catch {} done({ ok: false, status: "blocked", html: "" }); });
    req.on("error", () => done({ ok: false, status: "blocked", html: "" }));
  });
}

function createGeoMediaService({
  dataDir,
  ffmpegPath = "ffmpeg",
  nativeImage = null,
  gatewayClient = null,
  rasterizeSvg = null,
  downloadImage = downloadPublicImage,
  runExec = execFile,
  ioTimeoutMs = 3500,
  contentEngineDbPath = "",
  contentEngineDataDir = "",
  getProtectedIds = () => new Set(),
  clock = () => Date.now()
}) {
  const cacheRoot = path.join(dataDir, "media-cache");
  const libCacheDir = path.join(cacheRoot, "library");
  const chartCacheDir = path.join(cacheRoot, "charts");
  const aiCacheDir = path.join(cacheRoot, "ai");
  const indexFile = path.join(cacheRoot, "index.json");
  fs.mkdirSync(libCacheDir, { recursive: true });
  fs.mkdirSync(chartCacheDir, { recursive: true });
  fs.mkdirSync(aiCacheDir, { recursive: true });

  let store = { version: 3, sources: [], blockedFingerprints: [], curatedAssetIds: [], notes: [], evolution: { historicalFoundation: [], recentFocus: [] }, assets: [] };
  try {
    if (fs.existsSync(indexFile)) {
      const saved = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      store = {
        version: 3,
        sources: Array.isArray(saved.sources) ? saved.sources : [],
        blockedFingerprints: Array.isArray(saved.blockedFingerprints) ? saved.blockedFingerprints : [],
        curatedAssetIds: Array.isArray(saved.curatedAssetIds) ? [...new Set(saved.curatedAssetIds.map((x) => str(x, 120)).filter(Boolean))] : [],
        notes: Array.isArray(saved.notes) ? saved.notes : [],
        evolution: saved.evolution && typeof saved.evolution === "object" ? saved.evolution : { historicalFoundation: [], recentFocus: [] },
        assets: Array.isArray(saved.assets) ? saved.assets : []
      };
      // Migrate v1 single folderPath if present.
      if (!store.sources.length && typeof saved.folderPath === "string" && saved.folderPath) {
        store.sources.push({
          id: `src_${sha(saved.folderPath).slice(0, 16)}`,
          kind: "folder",
          path: saved.folderPath,
          label: sourceDisplayLabel(saved.folderPath, "folder"),
          isNetwork: isUncOrNetworkPath(saved.folderPath),
          online: true,
          count: store.assets.filter((a) => a.kind === "photo" || a.kind === "video_frame").length,
          scannedAt: saved.scannedAt || ""
        });
      }
    }
  } catch { /* broken cache index starts clean */ }

  const saveStore = () => writeJsonAtomic(indexFile, store);
  let storeDirtyOnLoad = false;
  if (Array.isArray(store.notes) && store.notes.length) {
    const cleanNotes = store.notes.filter((n) => n && isValidBusinessNoteText(n.title, n.snippet));
    if (cleanNotes.length !== store.notes.length) {
      store.notes = cleanNotes;
      storeDirtyOnLoad = true;
    }
  }
  if (store.evolution && typeof store.evolution === "object") {
    const nowLoadMs = clock();
    const cleanEvoList = (arr) => [...new Set((Array.isArray(arr) ? arr : [])
      .map((item) => stripStaleArchiveDates(String(item || "").trim(), nowLoadMs))
      .filter((s) => s && s.length >= 2 && !SENSITIVE_NAME.test(s) && !IRRELEVANT_MEDIA_NAME.test(s) && !NOISY_BUCKET_NAME.test(s)))];
    const nextRecent = cleanEvoList(store.evolution.recentFocus);
    const nextHist = cleanEvoList(store.evolution.historicalFoundation);
    if (JSON.stringify(nextRecent) !== JSON.stringify(store.evolution.recentFocus || [])
      || JSON.stringify(nextHist) !== JSON.stringify(store.evolution.historicalFoundation || [])) {
      store.evolution = { recentFocus: nextRecent, historicalFoundation: nextHist };
      storeDirtyOnLoad = true;
    }
  }
  const healPollutedDimensions = (a) => {
    if (!a || (a.kind !== "photo" && a.kind !== "video_frame") || !a.cacheFile) return false;
    const w = Number(a.width) || 0;
    const h = Number(a.height) || 0;
    if (w > 0 && h > 0 && Math.max(w, h) > 420) return false;
    if (!fs.existsSync(a.cacheFile)) return false;
    const hdr = readImageHeaderSize(a.cacheFile);
    if (hdr.width > 0 && hdr.height > 0 && (hdr.width > w || hdr.height > h)) {
      a.width = hdr.width;
      a.height = hdr.height;
      if (a.lowRes && Math.max(hdr.width, hdr.height) >= 500) a.lowRes = false;
      return true;
    }
    return false;
  };
  if (Array.isArray(store.assets) && store.assets.length) {
    const nowLoadMs = clock();
    const kept = [];
    for (const a of store.assets) {
      if (!a || !a.id) { storeDirtyOnLoad = true; continue; }
      if ((a.kind === "photo" || a.kind === "video_frame") && IRRELEVANT_MEDIA_NAME.test(`${a.label || ""} ${(a.tags || []).join(" ")}`)) {
        storeDirtyOnLoad = true;
        continue;
      }
      if ((a.kind === "photo" || a.kind === "video_frame")) {
        const tagBlob = `${a.label || ""} ${(a.tags || []).join(" ")}`;
        if (!a.isNoisyBucket && NOISY_BUCKET_NAME.test(tagBlob)) {
          a.isNoisyBucket = true;
          storeDirtyOnLoad = true;
        }
        if (healPollutedDimensions(a)) {
          storeDirtyOnLoad = true;
        }
        if (!a.capturedAt || !a.capturedTs) {
          const isVid = a.kind === "video_frame";
          const exif = (!isVid && a.cacheFile && fs.existsSync(a.cacheFile)) ? readJpegExifCaptureDate(a.cacheFile, nowLoadMs) : null;
          const fromPath = exif || parseDateFromPathOrName(tagBlob, nowLoadMs);
          if (fromPath) {
            Object.assign(a, fromPath);
          } else {
            const mt = Number(a.mtimeMs) || Date.parse(a.createdAt || "") || nowLoadMs;
            a.capturedAt = new Date(mt).toISOString().slice(0, 10);
            a.capturedTs = mt;
            a.dateSource = "fs_mtime";
            a.dateConfidence = "low";
          }
          storeDirtyOnLoad = true;
        }
      }
      kept.push(a);
    }
    if (kept.length !== store.assets.length) store.assets = kept;
  }
  const activeSourceIdSet = () => new Set((store.sources || []).map((s) => s?.id).filter(Boolean));
  const isActiveLibraryAsset = (a, activeIds = activeSourceIdSet()) => {
    if (!a || (a.kind !== "photo" && a.kind !== "video_frame")) return false;
    // Keep compatibility with legacy v1 entries or synthetic test fixtures without sourceIds.
    if (!Array.isArray(a.sourceIds)) return true;
    if (a.sourceIds.length === 0 || activeIds.size === 0) return false;
    return a.sourceIds.some((sid) => activeIds.has(sid));
  };
  const isActiveAsset = (assetId) => {
    const id = String(assetId || "").trim();
    if (!id) return false;
    const hit = store.assets.find((a) => a && a.id === id);
    if (!hit || !hit.cacheFile || !fs.existsSync(hit.cacheFile)) return false;
    if (hit.kind === "photo" || hit.kind === "video_frame") return isActiveLibraryAsset(hit);
    return true;
  };
  const pruneDetachedUnprotectedAssets = (protectedIds = new Set()) => {
    const activeIds = activeSourceIdSet();
    const keepSet = protectedIds instanceof Set ? protectedIds : new Set(Array.isArray(protectedIds) ? protectedIds : []);
    let changed = false;
    if (Array.isArray(store.curatedAssetIds) && store.curatedAssetIds.length) {
      const validCurIds = new Set(store.assets.filter((a) => isActiveLibraryAsset(a, activeIds)).map((a) => a.id));
      const nextCur = [...new Set(store.curatedAssetIds.filter((cid) => validCurIds.has(cid)))];
      if (nextCur.length !== store.curatedAssetIds.length) {
        store.curatedAssetIds = nextCur;
        changed = true;
      }
    }
    const nextAssets = store.assets.filter((a) => {
      if (!a || (a.kind !== "photo" && a.kind !== "video_frame")) return true;
      if (isActiveLibraryAsset(a, activeIds)) return true;
      return keepSet.has(a.id);
    });
    if (nextAssets.length !== store.assets.length) {
      store.assets = nextAssets;
      changed = true;
    }
    if (changed) {
      gcOrphanedLibCache();
      saveStore();
    }
    return changed;
  };
  if (Array.isArray(store.curatedAssetIds) && store.curatedAssetIds.length) {
    const initActiveIds = activeSourceIdSet();
    const validIds = new Set(store.assets.filter((a) => isActiveLibraryAsset(a, initActiveIds)).map((a) => a.id));
    const cleanedCurated = [...new Set(store.curatedAssetIds.filter((cid) => validIds.has(cid)))];
    if (cleanedCurated.length !== store.curatedAssetIds.length) {
      store.curatedAssetIds = cleanedCurated;
      storeDirtyOnLoad = true;
    }
  }
  if (storeDirtyOnLoad) { try { saveStore(); } catch {} }
  const blockedSet = () => new Set(store.blockedFingerprints || []);
  const curatedSet = () => new Set(store.curatedAssetIds || []);

  function getCuratedAssetIds() {
    const activeIds = activeSourceIdSet();
    const validIds = new Set(store.assets.filter((a) => isActiveLibraryAsset(a, activeIds)).map((a) => a.id));
    return [...new Set((store.curatedAssetIds || []).filter((id) => validIds.has(id)))];
  }

  function toggleCuratedAsset(assetId, curated) {
    const id = str(assetId, 120);
    if (!id) throw fail("GEO_ACTION_INVALID", "未指定素材编号。");
    const activeIds = activeSourceIdSet();
    const list = getCuratedAssetIds();
    const existsInCurated = list.includes(id);
    const wantOn = typeof curated === "boolean" ? curated : !existsInCurated;
    if (wantOn) {
      const hit = store.assets.find((a) => a.id === id && isActiveLibraryAsset(a, activeIds));
      if (hit && !existsInCurated) list.push(id);
    } else if (existsInCurated) {
      const idx = list.indexOf(id);
      if (idx >= 0) list.splice(idx, 1);
    }
    store.curatedAssetIds = list;
    saveStore();
    if (!wantOn) pruneDetachedUnprotectedAssets(typeof getProtectedIds === "function" ? getProtectedIds() : new Set());
    return { curatedIds: [...store.curatedAssetIds], curatedCount: store.curatedAssetIds.length };
  }

  function setCuratedAssets(assetIds = []) {
    const activeIds = activeSourceIdSet();
    const validIds = new Set(store.assets.filter((a) => isActiveLibraryAsset(a, activeIds)).map((a) => a.id));
    const next = [...new Set((Array.isArray(assetIds) ? assetIds : []).map((x) => str(x, 120)).filter((id) => validIds.has(id)))];
    store.curatedAssetIds = next;
    saveStore();
    pruneDetachedUnprotectedAssets(typeof getProtectedIds === "function" ? getProtectedIds() : new Set());
    return { curatedIds: [...store.curatedAssetIds], curatedCount: store.curatedAssetIds.length };
  }

  function makeThumbDataUrl(filePath) {
    if (nativeImage && typeof nativeImage.createFromPath === "function") {
      try {
        const img = nativeImage.createFromPath(filePath);
        if (!img.isEmpty()) {
          const size = img.getSize();
          const resized = size.width > 420 ? img.resize({ width: 420 }) : img;
          return { width: size.width, height: size.height, dataUrl: `data:image/jpeg;base64,${resized.toJPEG(78).toString("base64")}` };
        }
      } catch {}
    }
    try {
      const hdr = readImageHeaderSize(filePath);
      const bytes = fs.readFileSync(filePath);
      const mime = detectImageMime(bytes) || "image/jpeg";
      return { width: hdr.width || 0, height: hdr.height || 0, dataUrl: bytes.length <= 450_000 ? `data:${mime};base64,${bytes.toString("base64")}` : "" };
    } catch {
      return { width: 0, height: 0, dataUrl: "" };
    }
  }

  async function makeThumbAsync(filePath) {
    const hdr = readImageHeaderSize(filePath);
    if (nativeImage && typeof nativeImage.createThumbnailFromPath === "function") {
      try {
        const t = await nativeImage.createThumbnailFromPath(filePath, { width: 420, height: 420 });
        if (t && !t.isEmpty()) {
          const sz = t.getSize();
          return {
            width: hdr.width || sz.width || 0,
            height: hdr.height || sz.height || 0,
            dataUrl: `data:image/jpeg;base64,${t.toJPEG(78).toString("base64")}`
          };
        }
      } catch {}
    }
    try {
      if (hdr.width > 0 && hdr.height > 0 && fs.statSync(filePath).size > 8 * 1024 * 1024) {
        return { width: hdr.width, height: hdr.height, dataUrl: "" };
      }
    } catch {}
    const fb = makeThumbDataUrl(filePath);
    return { width: fb.width || hdr.width || 0, height: fb.height || hdr.height || 0, dataUrl: fb.dataUrl || "" };
  }

  function attachSourceToExisting(existing, sourceId, sourceSig = "") {
    if (sourceId && !Array.isArray(existing.sourceIds)) existing.sourceIds = [sourceId];
    else if (sourceId && !existing.sourceIds.includes(sourceId)) existing.sourceIds.push(sourceId);
    if (sourceSig && !existing.sourceSig) existing.sourceSig = sourceSig;
  }

  function findBySourceSig(sourceSig) {
    if (!sourceSig) return [];
    return store.assets.filter((a) => a && a.sourceSig === sourceSig && a.cacheFile && fs.existsSync(a.cacheFile));
  }

  async function cacheLibraryAssetsForFile(fullPath, stat, rootDir, sourceId) {
    if (SENSITIVE_NAME.test(fullPath) || IRRELEVANT_MEDIA_NAME.test(fullPath)) return [];
    const isVideo = VIDEO_EXT.test(fullPath);
    const fingerprint = sha(`${path.basename(fullPath)}|${stat.size}|${Math.floor(stat.mtimeMs)}`).slice(0, 24);
    const sourceSig = sha(`${fullPath.toLowerCase()}|${stat.size}|${Math.floor(stat.mtimeMs)}`).slice(0, 24);
    if (blockedSet().has(fingerprint)) return [];

    // O(1) incremental fast-path: reuse already cached assets for this exact file+mtime+size without reading NAS/spawning ffmpeg.
    const sigHits = findBySourceSig(sourceSig);
    if (sigHits.length) {
      for (const hit of sigHits) attachSourceToExisting(hit, sourceId, sourceSig);
      return sigHits;
    }
    const baseId = `lib_${fingerprint}`;
    const existingBase = store.assets.filter((a) => (a.id === baseId || a.id.startsWith(`${baseId}_f`)) && a.cacheFile && fs.existsSync(a.cacheFile));
    if (existingBase.length) {
      for (const hit of existingBase) attachSourceToExisting(hit, sourceId, sourceSig);
      return existingBase;
    }

    const tags = extractFolderTags(fullPath, rootDir);
    const relForNoise = rootDir ? path.relative(rootDir, fullPath) : path.basename(fullPath);
    const isNoisyBucket = NOISY_BUCKET_NAME.test(relForNoise);
    const defaultLabel = tags.at(-1) || (isVideo ? "活动视频抽帧" : "现场实拍图");
    const nowMs = clock();

    if (!isVideo) {
      // Preserve original pixels & format for normal photos; downscale oversized (>15 MB) masters to avoid bloating local disk cache.
      const rawExt = path.extname(fullPath).toLowerCase();
      const origExt = /^\.(jpe?g|png|webp)$/i.test(rawExt) ? (rawExt === ".jpeg" ? ".jpg" : rawExt) : ".jpg";
      let cachedOrig = path.join(libCacheDir, `${baseId}${origExt}`);
      let wroteResizedLarge = false;
      if (Number(stat?.size) > 15 * 1024 * 1024 && nativeImage && typeof nativeImage.createFromPath === "function") {
        try {
          const img = nativeImage.createFromPath(fullPath);
          if (!img.isEmpty()) {
            const { width, height } = img.getSize();
            const maxDim = Math.max(width || 0, height || 0);
            const scaled = maxDim > 2400
              ? (width >= height ? img.resize({ width: 2400, quality: "good" }) : img.resize({ height: 2400, quality: "good" }))
              : img;
            const jpgBuf = scaled.toJPEG(90);
            if (jpgBuf && jpgBuf.length > 0 && jpgBuf.length < Number(stat.size)) {
              cachedOrig = path.join(libCacheDir, `${baseId}.jpg`);
              fs.writeFileSync(cachedOrig, jpgBuf);
              wroteResizedLarge = true;
            }
          }
        } catch {}
      }
      if (!wroteResizedLarge) {
        await withTimeout(fsp.copyFile(fullPath, cachedOrig), ioTimeoutMs, "GEO_MEDIA_OFFLINE", "素材读取超时");
        const head = fs.readFileSync(cachedOrig).subarray(0, 64);
        if (!detectImageMime(head)) {
          try { fs.unlinkSync(cachedOrig); } catch {}
          if (nativeImage && typeof nativeImage.createFromPath === "function") {
            const img = nativeImage.createFromPath(fullPath);
            if (!img.isEmpty()) fs.writeFileSync(cachedOrig, img.toJPEG(95));
            else throw fail("GEO_MEDIA_UNREADABLE", "图片无法读取。");
          } else {
            throw fail("GEO_MEDIA_UNREADABLE", "图片无法读取。");
          }
        }
      }
      const thumb = await makeThumbAsync(cachedOrig);
      const captureMeta = extractMediaCaptureMeta({ filePath: cachedOrig, relPath: relForNoise, stat, nowMs, isVideo: false });
      const rawStem = path.basename(fullPath, path.extname(fullPath)).trim();
      const isCameraRollStem = /^(img|dsc|dji|pxl|mvimg|dcim|vid|mmexport|wx_camera|wechatimg|微信图片|图片|截图|screenshot|photo|image|pic)?[\s_()\-]*\d[\d\s_()\-]*$/iu.test(rawStem);
      const clusterId = isCameraRollStem
        ? `burst_${sha(path.dirname(fullPath).toLowerCase()).slice(0, 10)}_${Math.floor((Number(stat.mtimeMs) || 0) / 30_000)}`
        : `photo_${baseId}`;
      return [{
        id: baseId,
        fingerprint,
        sourceSig,
        clusterId,
        sourceIds: sourceId ? [sourceId] : [],
        kind: "photo",
        isNoisyBucket,
        usableForArticle: !isNoisyBucket,
        label: str(defaultLabel, 48),
        tags,
        visionIndexed: false,
        category: "other",
        visionSummary: "",
        visibleText: "",
        qualityScore: isNoisyBucket ? 4 : 5,
        width: thumb.width,
        height: thumb.height,
        previewDataUrl: thumb.dataUrl,
        cacheFile: cachedOrig,
        mtimeMs: stat.mtimeMs,
        ...captureMeta,
        createdAt: new Date(captureMeta.capturedTs || stat.mtimeMs || nowMs).toISOString()
      }];
    }

    // Multi-candidate video keyframe extraction: probe duration + creation_time, sample up to 5 timestamps,
    // score sharpness/brightness/border-padding, and keep the best 1-2 frames.
    const vidMeta = await probeVideoMeta(ffmpegPath, fullPath, runExec);
    const dur = vidMeta.durationSec;
    const captureMeta = extractMediaCaptureMeta({ filePath: fullPath, relPath: relForNoise, stat, videoCreationTime: vidMeta.creationTime, nowMs, isVideo: true });
    let offsets;
    if (dur > 0 && dur < 8) offsets = [Number(Math.min(1.5, dur * 0.30).toFixed(2)), Number(Math.min(dur - 0.3, dur * 0.72).toFixed(2))].filter((x, i, arr) => x > 0 && arr.indexOf(x) === i);
    else if (dur >= 8 && dur <= 25) offsets = [0.18, 0.42, 0.66, 0.84].map((r) => Number((dur * r).toFixed(2)));
    else if (dur > 25) offsets = [0.15, 0.32, 0.50, 0.68, 0.84].map((r) => Number((dur * r).toFixed(2)));
    else offsets = [2, 6, 12];

    const scoreExtractedFrame = (jpgPath, sizeBytes, thumb) => {
      const px = Math.max(1, (thumb.width || 640) * (thumb.height || 360));
      let score = Math.min(40, (sizeBytes / px) * 180);
      if (nativeImage && typeof nativeImage.createFromPath === "function") {
        try {
          const img = nativeImage.createFromPath(jpgPath);
          if (!img.isEmpty()) {
            const small = img.resize({ width: 64, height: 64 });
            const bmp = small.toBitmap();
            if (bmp && bmp.length >= 64 * 64 * 4) {
              const lum = new Float32Array(64 * 64);
              let sum = 0;
              for (let i = 0; i < 64 * 64; i++) {
                const o = i * 4;
                const y = 0.299 * bmp[o + 2] + 0.587 * bmp[o + 1] + 0.114 * bmp[o];
                lum[i] = y;
                sum += y;
              }
              const mean = sum / (64 * 64);
              if (mean < 28 || mean > 238) return -50;
              let grad = 0;
              for (let r = 1; r < 63; r++) {
                for (let c = 1; c < 63; c++) {
                  const idx = r * 64 + c;
                  grad += Math.abs(lum[idx] - lum[idx - 1]) + Math.abs(lum[idx] - lum[idx - 64]);
                }
              }
              const avgGrad = grad / (62 * 62);
              const bandStd = (r0, r1, c0, c1) => {
                let s = 0, s2 = 0, cnt = 0;
                for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) { const v = lum[r * 64 + c]; s += v; s2 += v * v; cnt++; }
                const m = s / Math.max(1, cnt);
                return Math.sqrt(Math.max(0, s2 / Math.max(1, cnt) - m * m));
              };
              const topStd = bandStd(0, 8, 0, 64);
              const botStd = bandStd(56, 64, 0, 64);
              const hasHardBorder = topStd < 6 || botStd < 6;
              score = avgGrad * 2.2 + (mean >= 65 && mean <= 195 ? 18 : 6) - (hasHardBorder ? 35 : 0);
            }
          }
        } catch {}
      }
      return score;
    };

    const clusterId = `vid_${fingerprint.slice(0, 16)}`;
    const candidates = [];
    for (let fIdx = 0; fIdx < offsets.length; fIdx++) {
      const tmpJpg = path.join(libCacheDir, `.cand_${baseId}_${fIdx}.jpg`);
      try {
        await runFfmpeg(ffmpegPath, ["-y", "-v", "error", "-ss", String(offsets[fIdx]), "-i", fullPath, "-frames:v", "1", "-q:v", "1", tmpJpg], runExec);
        if (!fs.existsSync(tmpJpg)) continue;
        const size = fs.statSync(tmpJpg).size;
        if (size < MIN_VIDEO_FRAME_BYTES) {
          try { fs.unlinkSync(tmpJpg); } catch {}
          continue;
        }
        const thumb = await makeThumbAsync(tmpJpg);
        const frameScore = scoreExtractedFrame(tmpJpg, size, thumb);
        candidates.push({ fIdx, tmpJpg, size, thumb, frameScore });
      } catch {
        try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch {}
      }
    }

    candidates.sort((a, b) => b.frameScore - a.frameScore);
    const maxFramesForVideo = dur >= 15 ? 2 : 1;
    const keepCount = Math.min(maxFramesForVideo, candidates.filter((c) => c.frameScore > -20).length || (candidates.length ? 1 : 0));
    const winners = candidates.slice(0, keepCount);
    for (const loser of candidates.slice(keepCount)) {
      try { if (fs.existsSync(loser.tmpJpg)) fs.unlinkSync(loser.tmpJpg); } catch {}
    }

    const outItems = [];
    for (let wIdx = 0; wIdx < winners.length; wIdx++) {
      const cand = winners[wIdx];
      const frameId = wIdx === 0 ? baseId : `${baseId}_f${wIdx}`;
      const cachedJpg = path.join(libCacheDir, `${frameId}.jpg`);
      try {
        fs.renameSync(cand.tmpJpg, cachedJpg);
      } catch {
        try { fs.copyFileSync(cand.tmpJpg, cachedJpg); fs.unlinkSync(cand.tmpJpg); } catch {}
      }
      if (!fs.existsSync(cachedJpg)) continue;
      const isBadFrame = cand.frameScore <= -20;
      outItems.push({
        id: frameId,
        fingerprint: wIdx === 0 ? fingerprint : `${fingerprint}_f${wIdx}`,
        sourceSig,
        clusterId,
        sourceIds: sourceId ? [sourceId] : [],
        kind: "video_frame",
        isNoisyBucket,
        usableForArticle: !isNoisyBucket && !isBadFrame,
        label: str(`${defaultLabel}${winners.length > 1 ? `·画面${wIdx + 1}` : ""}`, 48),
        tags,
        visionIndexed: false,
        category: "other",
        visionSummary: "",
        visibleText: "",
        qualityScore: isBadFrame ? 3 : (isNoisyBucket ? 4 : 5),
        width: cand.thumb.width,
        height: cand.thumb.height,
        previewDataUrl: cand.thumb.dataUrl,
        cacheFile: cachedJpg,
        mtimeMs: stat.mtimeMs,
        ...captureMeta,
        createdAt: new Date(captureMeta.capturedTs || stat.mtimeMs || nowMs).toISOString()
      });
    }

    if (!outItems.length) {
      const cachedJpg = path.join(libCacheDir, `${baseId}.jpg`);
      await runFfmpeg(ffmpegPath, ["-y", "-v", "error", "-ss", "0", "-i", fullPath, "-frames:v", "1", "-q:v", "1", cachedJpg], runExec);
      if (fs.existsSync(cachedJpg) && fs.statSync(cachedJpg).size > 0) {
        const thumb = await makeThumbAsync(cachedJpg);
        const lowQuality = fs.statSync(cachedJpg).size < MIN_VIDEO_FRAME_BYTES;
        outItems.push({
          id: baseId,
          fingerprint,
          sourceSig,
          clusterId,
          sourceIds: sourceId ? [sourceId] : [],
          kind: "video_frame",
          isNoisyBucket,
          usableForArticle: !isNoisyBucket && !lowQuality,
          label: str(defaultLabel, 48),
          tags,
          visionIndexed: false,
          category: "other",
          visionSummary: "",
          visibleText: "",
          qualityScore: lowQuality ? 3 : (isNoisyBucket ? 4 : 5),
          width: thumb.width,
          height: thumb.height,
          previewDataUrl: thumb.dataUrl,
          cacheFile: cachedJpg,
          mtimeMs: stat.mtimeMs,
          ...captureMeta,
          createdAt: new Date(captureMeta.capturedTs || stat.mtimeMs || nowMs).toISOString()
        });
      }
    }
    return outItems;
  }

  async function cacheLibraryItem(fullPath, stat, rootDir, sourceId) {
    const items = await cacheLibraryAssetsForFile(fullPath, stat, rootDir, sourceId);
    return items[0] || null;
  }

  function mergeAndPruneAssets(newItems, protectedIds = new Set()) {
    const byId = new Map();
    for (const item of [...newItems, ...store.assets]) {
      if (!item || !item.id || blockedSet().has(item.fingerprint)) continue;
      if (!byId.has(item.id)) byId.set(item.id, item);
      else {
        const cur = byId.get(item.id);
        cur.sourceIds = [...new Set([...(cur.sourceIds || []), ...(item.sourceIds || [])])];
        if (item.visionIndexed && !cur.visionIndexed) {
          Object.assign(cur, {
            visionIndexed: true,
            category: item.category,
            visionSummary: item.visionSummary,
            visibleText: item.visibleText,
            qualityScore: item.qualityScore,
            label: item.visionSummary ? str(item.visionSummary, 32) : cur.label
          });
        }
      }
    }
    const all = [...byId.values()];
    const nowMs = clock();
    const freshCutoff = nowMs - 60 * 86_400_000;
    const tsOf = (a) => Number(a?.capturedTs) || Number(a?.mtimeMs) || Date.parse(a?.createdAt || "") || 0;
    const newPinnedIds = new Set(newItems.filter((x) => x && x.id && x.kind !== "photo" && x.kind !== "video_frame").map((x) => x.id));
    if (all.length <= MAX_TOTAL_ASSETS) {
      store.assets = all;
      return;
    }
    const curSet = curatedSet();
    const pinned = all.filter((a) => protectedIds.has(a.id) || newPinnedIds.has(a.id) || curSet.has(a.id));
    const pinnedSet = new Set(pinned.map((a) => a.id));
    const rest = all.filter((a) => !pinnedSet.has(a.id)).sort((a, b) => tsOf(b) - tsOf(a));
    // Guarantee up to 800 slots for genuinely recent media (captured within 60 days) before older archives fill remaining capacity.
    const recentReserve = rest.filter((a) => tsOf(a) >= freshCutoff && !a.isNoisyBucket).slice(0, 800);
    const recentSet = new Set(recentReserve.map((a) => a.id));
    const tail = rest.filter((a) => !recentSet.has(a.id));
    const combined = [...pinned, ...recentReserve, ...tail];
    store.assets = pinned.length >= MAX_TOTAL_ASSETS ? pinned : combined.slice(0, MAX_TOTAL_ASSETS);
    gcOrphanedLibCache();
  }

  function gcOrphanedLibCache() {
    try {
      if (!fs.existsSync(libCacheDir)) return 0;
      const keepFiles = new Set();
      const keepIds = new Set();
      for (const a of store.assets) {
        if (a?.cacheFile) keepFiles.add(path.basename(String(a.cacheFile)).toLowerCase());
        if (a?.id) keepIds.add(String(a.id).toLowerCase());
      }
      let removed = 0;
      for (const name of fs.readdirSync(libCacheDir)) {
        if (!/^lib_/i.test(name)) continue;
        const lower = name.toLowerCase();
        const stem = path.basename(lower, path.extname(lower));
        if (keepFiles.has(lower) || keepIds.has(stem)) continue;
        try { fs.unlinkSync(path.join(libCacheDir, name)); removed++; } catch {}
      }
      return removed;
    } catch {
      return 0;
    }
  }

  // Two-phase BFS + O(1) incremental scan for multi-TB network shares:
  // 1. Breadth-first enumerates depth 0..4 concurrently so a stale parent folder mtime (e.g. 产品视频 2026-10-29) never hides newer child folders (e.g. 9.无人机 2026-12-14).
  // 2. Stats media files concurrently and sorts by newest mtimeMs descending, taking up to 8 newest mixed photos/videos per core business bucket.
  // 3. Reuses already-cached assets in O(1) via sourceSig and runs ffmpeg/resize with 5-way concurrency for genuinely new files.
  async function scanFolder(targetFolder, { protectedIds = new Set(), autoVision = true, onPrivacyBlocked = null } = {}) {
    const dir = str(targetFolder, 1000);
    if (!dir || (!path.isAbsolute(dir) && !isUncOrNetworkPath(dir))) {
      throw fail("GEO_MEDIA_FOLDER_INVALID", "请选择一个有效的本地或网盘素材文件夹。");
    }
    const baseName = path.basename(dir.replace(/[\\/]+$/u, ""));
    if (SENSITIVE_NAME.test(baseName) || IRRELEVANT_MEDIA_NAME.test(baseName)) {
      throw fail("GEO_MEDIA_FOLDER_SENSITIVE", "该文件夹包含财务、隐私或非业务字样，出于保护不会导入。");
    }

    const sourceId = `src_${sha(dir.toLowerCase()).slice(0, 16)}`;
    let existingSource = store.sources.find((s) => s.id === sourceId);
    let rootStat;
    try {
      rootStat = await withTimeout(fsp.stat(dir), ioTimeoutMs, "GEO_MEDIA_OFFLINE", "素材目录或共享网盘当前未连接，已保留之前缓存的高清图片继续可用。");
    } catch (err) {
      if (existingSource) {
        existingSource.online = false;
        saveStore();
      }
      throw err;
    }
    if (!rootStat.isDirectory()) throw fail("GEO_MEDIA_FOLDER_INVALID", "所选位置不是文件夹。");

    const scanDeadline = Date.now() + MAX_SCAN_DURATION_MS;
    let visitedDirs = 0;
    let lstatCalls = 0;
    let filesSeen = 0;
    let imagesSeen = 0;
    let videosSeen = 0;
    const buckets = new Map();
    const noteCandidates = [];
    const dirTimeline = [];

    const bucketKeyFor = (fileDir) => {
      const rel = path.relative(dir, fileDir);
      if (!rel || rel === ".") return "__root__";
      const segs = rel.split(path.sep).filter(Boolean);
      return segs.slice(0, 2).join("/");
    };

    const pickMediaCandidateNames = (names) => {
      if (names.length <= 400) return names;
      const recentHint = /(?:202[56]|12月|11月|10月|9月|无人机|培训|实训|探厂|展)/u;
      const picked = new Set();
      for (const n of names) {
        if (recentHint.test(n) && picked.size < 160) picked.add(n);
      }
      for (const n of names.slice(0, 120)) picked.add(n);
      for (const n of names.slice(-120)) picked.add(n);
      const step = Math.max(1, Math.floor(names.length / 160));
      for (let i = 0; i < names.length && picked.size < 400; i += step) picked.add(names[i]);
      return [...picked];
    };

    // Phase 1: Breadth-First directory enumeration (depth 0 -> MAX_SCAN_DEPTH)
    let frontier = [{ currentDir: dir, depth: 0 }];
    while (frontier.length && visitedDirs < MAX_VISITED_DIRS && lstatCalls < MAX_LSTAT_CALLS && Date.now() <= scanDeadline) {
      const batch = frontier.slice(0, 6);
      frontier = frontier.slice(6);
      const nextLayer = [];
      await Promise.all(batch.map(async ({ currentDir, depth }) => {
        if (visitedDirs >= MAX_VISITED_DIRS || lstatCalls >= MAX_LSTAT_CALLS || Date.now() > scanDeadline) return;
        visitedDirs++;
        let entries;
        try { entries = await withTimeout(fsp.readdir(currentDir, { withFileTypes: true }), ioTimeoutMs); } catch { return; }

        const subDirs = [];
        const mediaEntries = [];
        const docEntries = [];

        for (const entry of entries) {
          if (!entry.name || entry.name.startsWith(".") || SENSITIVE_NAME.test(entry.name) || IRRELEVANT_MEDIA_NAME.test(entry.name)) continue;
          if (typeof entry.isSymbolicLink === "function" && entry.isSymbolicLink()) continue;
          if (typeof entry.isDirectory === "function" && entry.isDirectory()) {
            subDirs.push(entry.name);
          } else if (typeof entry.isFile === "function" && entry.isFile()) {
            if (IMAGE_EXT.test(entry.name) || VIDEO_EXT.test(entry.name)) mediaEntries.push(entry.name);
            else if (NOTE_EXT.test(entry.name)) docEntries.push(entry.name);
          }
        }

        const bKey = bucketKeyFor(currentDir);
        const relCurrent = path.relative(dir, currentDir);
        const bucketNoisy = Boolean(relCurrent && NOISY_BUCKET_NAME.test(relCurrent));
        filesSeen += mediaEntries.length + docEntries.length;
        for (const name of mediaEntries) {
          if (VIDEO_EXT.test(name)) videosSeen++;
          else imagesSeen++;
        }
        const mediaNames = pickMediaCandidateNames(mediaEntries);
        let dirNewestMs = 0;

        await runWithConcurrency(mediaNames, 12, async (name) => {
          if (lstatCalls >= MAX_LSTAT_CALLS || Date.now() > scanDeadline) return;
          const full = path.join(currentDir, name);
          let st;
          try { lstatCalls++; st = await withTimeout(fsp.lstat(full), ioTimeoutMs); } catch { return; }
          if (st.isSymbolicLink() || !st.isFile() || st.size < MIN_IMAGE_BYTES) return;
          if (!buckets.has(bKey)) buckets.set(bKey, { key: bKey, noisy: bucketNoisy, newestMs: 0, items: [] });
          const b = buckets.get(bKey);
          const mt = Number(st.mtimeMs) || 0;
          if (mt > b.newestMs) b.newestMs = mt;
          if (mt > dirNewestMs) dirNewestMs = mt;
          b.items.push({ full, st, leafDir: currentDir, isVideo: VIDEO_EXT.test(name), noisy: bucketNoisy });
        });

        for (const name of docEntries.slice(0, 12)) {
          if (lstatCalls >= MAX_LSTAT_CALLS || Date.now() > scanDeadline) break;
          const full = path.join(currentDir, name);
          let st;
          try { lstatCalls++; st = await withTimeout(fsp.lstat(full), ioTimeoutMs); } catch { continue; }
          if (!st.isSymbolicLink() && st.isFile() && st.size > 20 && st.size <= MAX_NOTE_FILE_BYTES) {
            noteCandidates.push({ full, st, title: path.basename(name, path.extname(name)) });
          }
        }

        if (depth > 0 && depth <= 2 && !bucketNoisy) {
          const dName = path.basename(currentDir);
          if (dName.length >= 2 && !/^\d{2}\.\d{2}$/u.test(dName)) {
            dirTimeline.push({ name: dName, mtimeMs: dirNewestMs || 0, depth });
          }
        }

        if (depth < MAX_SCAN_DEPTH) {
          const subInfos = [];
          await runWithConcurrency(subDirs.slice(0, 60), 8, async (dName) => {
            if (lstatCalls >= MAX_LSTAT_CALLS || Date.now() > scanDeadline) return;
            const fullDir = path.join(currentDir, dName);
            let st;
            try { lstatCalls++; st = await withTimeout(fsp.lstat(fullDir), ioTimeoutMs); } catch { return; }
            if (st.isSymbolicLink() || !st.isDirectory()) return;
            const noisy = NOISY_BUCKET_NAME.test(dName);
            subInfos.push({ currentDir: fullDir, depth: depth + 1, mtimeMs: st.mtimeMs || 0, noisy });
          });
          subInfos.sort((a, b) => (a.noisy - b.noisy) || (b.mtimeMs - a.mtimeMs));
          for (const sub of subInfos) nextLayer.push(sub);
        }
      }));
      if (nextLayer.length) {
        nextLayer.sort((a, b) => (a.noisy - b.noisy) || (b.mtimeMs - a.mtimeMs));
        frontier.push(...nextLayer);
      }
    }

    let truncatedReason = "";
    if (frontier.length) {
      if (visitedDirs >= MAX_VISITED_DIRS) truncatedReason = "dir_limit";
      else if (lstatCalls >= MAX_LSTAT_CALLS) truncatedReason = "file_limit";
      else if (Date.now() > scanDeadline) truncatedReason = "timeout";
    }

    // Build company evolution timeline from actual bucket newest file timestamps.
    const timelineSource = buckets.size
      ? [...buckets.values()].filter((b) => !b.noisy && b.key !== "__root__").map((b) => ({ name: b.key.split("/").at(-1), mtimeMs: b.newestMs }))
      : dirTimeline;
    if (timelineSource.length) {
      const sortedByTime = [...timelineSource].filter((d) => d.name && d.name.length >= 2 && !/^\d{2}\.\d{2}$/u.test(d.name)).sort((a, b) => b.mtimeMs - a.mtimeMs);
      const recentNames = [...new Set(sortedByTime.slice(0, 12).map((d) => withoutPromptTokens(str(d.name, 36))))].slice(0, 8);
      const olderNames = [...new Set(sortedByTime.slice(-10).reverse().map((d) => withoutPromptTokens(str(d.name, 36))).filter((n) => !recentNames.includes(n)))].slice(0, 6);
      store.evolution = {
        recentFocus: recentNames.length ? recentNames : (store.evolution?.recentFocus || []),
        historicalFoundation: olderNames.length ? olderNames : (store.evolution?.historicalFoundation || [])
      };
    }

    // Extract up to 8 newest readable business notes (.txt/.md/.docx).
    noteCandidates.sort((a, b) => (b.st.mtimeMs || 0) - (a.st.mtimeMs || 0));
    const extractedNotes = [];
    for (const nc of noteCandidates.slice(0, 8)) {
      try {
        const snippet = await extractSafeNoteText(nc.full, nc.st, ioTimeoutMs);
        if (snippet) {
          extractedNotes.push({
            id: `note_${sha(nc.full).slice(0, 16)}`,
            sourceId,
            title: withoutPromptTokens(str(nc.title, 48)),
            snippet,
            updatedAt: new Date(nc.st.mtimeMs || clock()).toISOString()
          });
        }
      } catch {}
    }
    if (extractedNotes.length) {
      const byNoteId = new Map([...extractedNotes, ...(store.notes || [])].map((n) => [n.id, n]));
      store.notes = [...byNoteId.values()].slice(0, 10);
    }

    // Stratified bucket selection: prioritize real photos over videos within each bucket and cap video frames when a folder already has >= 4 photos.
    const orderedBuckets = [...buckets.values()].sort((a, b) => (a.noisy - b.noisy) || (b.newestMs - a.newestMs));
    const picked = [];
    const pickedPaths = new Set();
    const leafCounts = new Map();
    const leafPhotoCounts = new Map();
    const leafVideoCounts = new Map();
    const canPickItem = (item) => {
      if (pickedPaths.has(item.full)) return false;
      const lk = item.leafDir || "__root__";
      if ((leafCounts.get(lk) || 0) >= MAX_PER_LEAF_DIR) return false;
      if (item.isVideo && (leafPhotoCounts.get(lk) || 0) >= 4 && (leafVideoCounts.get(lk) || 0) >= 2) return false;
      return true;
    };
    const markPickedItem = (item) => {
      pickedPaths.add(item.full);
      const lk = item.leafDir || "__root__";
      leafCounts.set(lk, (leafCounts.get(lk) || 0) + 1);
      if (item.isVideo) leafVideoCounts.set(lk, (leafVideoCounts.get(lk) || 0) + 1);
      else leafPhotoCounts.set(lk, (leafPhotoCounts.get(lk) || 0) + 1);
      picked.push(item);
    };
    for (const b of orderedBuckets) {
      b.items.sort((x, y) => (Number(x.isVideo) - Number(y.isVideo)) || ((y.st.mtimeMs || 0) - (x.st.mtimeMs || 0)));
      const quota = b.noisy ? 1 : (orderedBuckets.length <= 3 ? MAX_PER_SOURCE : MAX_PER_LEAF_DIR);
      let takenInBucket = 0;
      for (const item of b.items) {
        if (picked.length >= MAX_PER_SOURCE || takenInBucket >= quota) break;
        if (canPickItem(item)) {
          markPickedItem(item);
          takenInBucket++;
        }
      }
      if (picked.length >= MAX_PER_SOURCE) break;
    }
    if (picked.length < MAX_PER_SOURCE) {
      const coreBuckets = orderedBuckets.filter((x) => !x.noisy);
      for (const enforceLeafCap of [true, false]) {
        if (picked.length >= MAX_PER_SOURCE) break;
        const cursors = new Map(coreBuckets.map((b) => [b.key, 0]));
        while (picked.length < MAX_PER_SOURCE) {
          let progressed = false;
          for (const b of coreBuckets) {
            let cur = cursors.get(b.key) || 0;
            while (cur < b.items.length && (enforceLeafCap ? !canPickItem(b.items[cur]) : pickedPaths.has(b.items[cur].full))) cur++;
            cursors.set(b.key, cur + 1);
            const item = b.items[cur];
            if (item) {
              markPickedItem(item);
              progressed = true;
              if (picked.length >= MAX_PER_SOURCE) break;
            }
          }
          if (!progressed) break;
        }
      }
    }

    const added = [];
    await runWithConcurrency(picked.slice(0, MAX_PER_SOURCE), 5, async (item) => {
      try {
        const cachedList = await cacheLibraryAssetsForFile(item.full, item.st, dir, sourceId);
        if (cachedList.length) added.push(...cachedList);
      } catch { /* single unreadable file skipped */ }
    });

    const nowIso = new Date(clock()).toISOString();
    const sourceRecord = {
      id: sourceId,
      kind: "folder",
      path: dir,
      label: sourceDisplayLabel(dir, "folder"),
      isNetwork: isUncOrNetworkPath(dir),
      online: true,
      count: added.length,
      dirsVisited: visitedDirs,
      filesSeen,
      imagesSeen,
      videosSeen,
      cached: added.length,
      truncated: Boolean(truncatedReason),
      truncatedReason,
      scannedAt: nowIso
    };
    store.sources = [sourceRecord, ...store.sources.filter((s) => s.id !== sourceId)];
    mergeAndPruneAssets(added, protectedIds);
    saveStore();

    if (autoVision) await indexUnanalyzedAssets({ maxBatches: 24, onPrivacyBlocked }).catch(() => {});
    return publicSnapshot();
  }

  async function importFiles(filePaths = [], { sourceKind = "files", protectedIds = new Set(), autoVision = true, onPrivacyBlocked = null, extraTags = [], markUserTopicUpload = false, onImportedIds = null } = {}) {
    const validPaths = (Array.isArray(filePaths) ? filePaths : []).map((f) => str(f, 1000)).filter(Boolean);
    if (!validPaths.length) return publicSnapshot();
    const cleanExtraTags = (Array.isArray(extraTags) ? extraTags : []).map((t) => str(t, 28)).filter((t) => t && t.length >= 2 && !SENSITIVE_NAME.test(t));
    const sourceId = sourceKind === "main_library" ? "src_main_library" : "src_manual_files";
    const added = [];
    await runWithConcurrency(validPaths.slice(0, MAX_PER_SOURCE), 5, async (full) => {
      if (SENSITIVE_NAME.test(full) || IRRELEVANT_MEDIA_NAME.test(full)) return;
      try {
        const st = await withTimeout(fsp.lstat(full), ioTimeoutMs);
        if (st.isSymbolicLink() || !st.isFile()) return;
        if (NOTE_EXT.test(full) && st.size <= MAX_NOTE_FILE_BYTES) {
          const snippet = await extractSafeNoteText(full, st, ioTimeoutMs).catch(() => "");
          if (snippet) {
            const note = {
              id: `note_${sha(full).slice(0, 16)}`,
              sourceId,
              title: withoutPromptTokens(str(path.basename(full, path.extname(full)), 48)),
              snippet,
              updatedAt: new Date(st.mtimeMs || clock()).toISOString()
            };
            store.notes = [note, ...(store.notes || []).filter((n) => n.id !== note.id)].slice(0, 10);
          }
          return;
        }
        if (st.size < MIN_IMAGE_BYTES) return;
        if (!IMAGE_EXT.test(full) && !VIDEO_EXT.test(full)) return;
        const cachedList = await cacheLibraryAssetsForFile(full, st, path.dirname(full), sourceId);
        for (const item of cachedList) {
          if (cleanExtraTags.length) {
            item.tags = [...new Set([...(item.tags || []), ...cleanExtraTags])].slice(0, 10);
          }
          if (markUserTopicUpload) {
            item.userTopicUpload = true;
            item.isNoisyBucket = false;
            item.usableForArticle = true;
            item.qualityScore = Math.max(8, Number(item.qualityScore) || 8);
            if (item.dateConfidence !== "high") item.dateConfidence = "medium";
          }
        }
        if (cachedList.length) added.push(...cachedList);
      } catch { /* offline or unreadable single path skipped */ }
    });
    const prevCount = store.assets.filter((a) => (a.sourceIds || []).includes(sourceId)).length;
    const sourceRecord = {
      id: sourceId,
      kind: sourceKind,
      path: "",
      label: sourceDisplayLabel("", sourceKind),
      isNetwork: false,
      online: true,
      count: Math.max(prevCount, added.length),
      scannedAt: new Date(clock()).toISOString()
    };
    store.sources = [sourceRecord, ...store.sources.filter((s) => s.id !== sourceId)];
    mergeAndPruneAssets(added, protectedIds);
    saveStore();
    if (typeof onImportedIds === "function") {
      try { onImportedIds(added.map((a) => a.id)); } catch {}
    }
    if (autoVision && added.length) await indexUnanalyzedAssets({ maxBatches: 24, onPrivacyBlocked }).catch(() => {});
    return publicSnapshot();
  }

  async function rotateAsset(assetId, deltaDeg = 90) {
    const asset = recoverOrFindAsset(assetId);
    if (!asset) throw fail("GEO_MEDIA_MISSING", "没有找到这张图片。");
    const rawDeg = Number(deltaDeg) || 90;
    const deg = ((Math.round(rawDeg / 90) * 90) % 360 + 360) % 360;
    if (!deg) {
      return { id: asset.id, width: Number(asset.width) || 0, height: Number(asset.height) || 0, rotation: Number(asset.rotation) || 0, previewDataUrl: asset.previewDataUrl || "" };
    }
    let rotatedPhysically = false;
    if (asset.cacheFile && fs.existsSync(asset.cacheFile) && ffmpegPath) {
      const ext = path.extname(asset.cacheFile) || ".jpg";
      const tmpFile = path.join(path.dirname(asset.cacheFile), `.rot_${asset.id}_${Date.now()}${ext}`);
      const vf = deg === 90 ? "transpose=1" : deg === 180 ? "transpose=1,transpose=1" : "transpose=2";
      try {
        await runFfmpeg(ffmpegPath, ["-y", "-v", "error", "-i", asset.cacheFile, "-vf", vf, "-q:v", "2", tmpFile], runExec, 15_000);
        if (fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 0) {
          fs.renameSync(tmpFile, asset.cacheFile);
          const thumb = await makeThumbAsync(asset.cacheFile);
          asset.width = thumb.width || (deg === 180 ? asset.width : asset.height);
          asset.height = thumb.height || (deg === 180 ? asset.height : asset.width);
          if (thumb.dataUrl) asset.previewDataUrl = thumb.dataUrl;
          asset.rotation = 0;
          rotatedPhysically = true;
        }
      } catch {
        try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
      }
    }
    if (!rotatedPhysically) {
      if (deg === 90 || deg === 270) {
        const w = Number(asset.width) || 0;
        const h = Number(asset.height) || 0;
        if (w > 0 && h > 0) { asset.width = h; asset.height = w; }
      }
      asset.rotation = ((Number(asset.rotation) || 0) + deg) % 360;
    }
    saveStore();
    return {
      id: asset.id,
      label: asset.label || "",
      visionSummary: asset.visionSummary || "",
      width: Number(asset.width) || 0,
      height: Number(asset.height) || 0,
      rotation: Number(asset.rotation) || 0,
      userTopicUpload: Boolean(asset.userTopicUpload),
      previewDataUrl: asset.previewDataUrl || ""
    };
  }

  function removeAsset(assetId) {
    const id = str(assetId, 120);
    if (!id) throw fail("GEO_ACTION_INVALID", "未指定要删除的图片。");
    const target = store.assets.find((a) => a.id === id);
    if (!target) return { removedId: id, existed: false };
    if (!Array.isArray(store.blockedFingerprints)) store.blockedFingerprints = [];
    if (target.fingerprint && !store.blockedFingerprints.includes(target.fingerprint)) {
      store.blockedFingerprints.push(target.fingerprint);
    }
    if (target.sourceSig && !store.blockedFingerprints.includes(target.sourceSig)) {
      store.blockedFingerprints.push(target.sourceSig);
    }
    if (target.cacheFile) {
      const resolved = path.resolve(target.cacheFile);
      const rootResolved = path.resolve(cacheRoot);
      if (resolved.startsWith(rootResolved + path.sep)) {
        try { if (fs.existsSync(resolved)) fs.unlinkSync(resolved); } catch {}
      }
    }
    store.assets = store.assets.filter((a) => a.id !== id);
    if (Array.isArray(store.curatedAssetIds)) {
      store.curatedAssetIds = store.curatedAssetIds.filter((cid) => cid !== id);
    }
    saveStore();
    return { removedId: id, existed: true };
  }

  // Zero-ffmpeg millisecond ingestion directly from content-engine.sqlite3 ready keyframe derivatives & available locations.
  async function syncContentEngineLibrary({ protectedIds = new Set(), autoVision = false, onPrivacyBlocked = null, maxItems = MAX_PER_SOURCE } = {}) {
    if (!contentEngineDbPath || !fs.existsSync(contentEngineDbPath)) return null;
    const sqlAssets = `
      SELECT a.id AS asset_id, a.media_kind, a.display_name, a.created_at,
             al.absolute_path, al.size_bytes, CAST(al.modified_ns / 1000000 AS INTEGER) AS mtime_ms
      FROM assets a
      LEFT JOIN asset_locations al ON al.asset_id = a.id AND al.is_available = 1
      WHERE a.archived_at IS NULL
      ORDER BY COALESCE(mtime_ms, 0) DESC, a.created_at DESC
      LIMIT ?
    `;
    const sqlFrames = `
      SELECT d.id AS derivative_id, d.asset_id, d.relative_path,
             ms.quality_score, ms.tags_json, ms.shot_type, ms.start_ms
      FROM asset_derivatives d
      LEFT JOIN media_segments ms ON ms.thumbnail_derivative_id = d.id
      WHERE d.derivative_kind = 'keyframe' AND d.status = 'ready'
      ORDER BY COALESCE(ms.quality_score, 0.5) DESC, COALESCE(ms.start_ms, 0) ASC
    `;
    let rows = [];
    let frameRows = [];
    let sqliteLoaded = false;
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(contentEngineDbPath, { readOnly: true });
      try {
        rows = db.prepare(sqlAssets).all(maxItems);
        frameRows = db.prepare(sqlFrames).all();
        sqliteLoaded = true;
      } finally {
        db.close();
      }
    } catch {
      // Electron 32 (Node 20) lacks node:sqlite; use read-only Node 24 CLI or Python sqlite3 fallback.
      const nodeScript = [
        "const { DatabaseSync } = require('node:sqlite');",
        "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
        "try {",
        "  const rows = db.prepare(process.argv[2]).all(Number(process.argv[4]));",
        "  const frameRows = db.prepare(process.argv[3]).all();",
        "  process.stdout.write(JSON.stringify({ rows, frameRows }));",
        "} finally { db.close(); }"
      ].join("\n");
      for (const nodeBin of [process.env.XIAOXI_SQLITE_NODE_BIN, "node"].filter(Boolean)) {
        try {
          const out = await new Promise((resolve, reject) => {
            runExec(nodeBin, ["-e", nodeScript, contentEngineDbPath, sqlAssets, sqlFrames, String(maxItems)], { timeout: ioTimeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
              if (err) reject(err);
              else resolve(String(stdout || ""));
            });
          });
          const parsed = JSON.parse(out);
          rows = Array.isArray(parsed?.rows) ? parsed.rows : [];
          frameRows = Array.isArray(parsed?.frameRows) ? parsed.frameRows : [];
          sqliteLoaded = true;
          break;
        } catch {}
      }
      if (!sqliteLoaded) {
        const pyScript = [
          "import json, sqlite3, sys",
          "p = sys.argv[1].replace('\\\\', '/')",
          "conn = sqlite3.connect(f'file:{p}?mode=ro', uri=True)",
          "conn.row_factory = sqlite3.Row",
          `rows = [dict(r) for r in conn.execute(${JSON.stringify(sqlAssets)}, (int(sys.argv[2]),)).fetchall()]`,
          `frames = [dict(r) for r in conn.execute(${JSON.stringify(sqlFrames)}).fetchall()]`,
          "conn.close()",
          "print(json.dumps({'rows': rows, 'frameRows': frames}, ensure_ascii=False))"
        ].join("\n");
        for (const [bin, prefix] of [["python", []], ["py", ["-3"]]]) {
          try {
            const out = await new Promise((resolve, reject) => {
              runExec(bin, [...prefix, "-c", pyScript, contentEngineDbPath, String(maxItems)], { timeout: ioTimeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
                if (err) reject(err);
                else resolve(String(stdout || ""));
              });
            });
            const parsed = JSON.parse(out);
            rows = Array.isArray(parsed?.rows) ? parsed.rows : [];
            frameRows = Array.isArray(parsed?.frameRows) ? parsed.frameRows : [];
            sqliteLoaded = true;
            break;
          } catch {}
        }
      }
    }
    if (!sqliteLoaded) return null;

    const framesByAsset = new Map();
    for (const f of frameRows) {
      if (!framesByAsset.has(f.asset_id)) framesByAsset.set(f.asset_id, []);
      framesByAsset.get(f.asset_id).push(f);
    }

    const sourceId = "src_main_library";
    const added = [];
    const fallbackFiles = [];
    let reextractedCount = 0;
    for (const row of rows) {
      if (added.length >= MAX_PER_SOURCE) break;
      const mtimeMs = Number(row.mtime_ms) || Date.parse(row.created_at || "") || clock();
      const baseLabel = str(path.basename(row.display_name || row.absolute_path || "素材", path.extname(row.display_name || row.absolute_path || "")), 36);
      if (SENSITIVE_NAME.test(baseLabel) || IRRELEVANT_MEDIA_NAME.test(baseLabel)) continue;

      const frames = framesByAsset.get(row.asset_id) || [];
      if (frames.length && contentEngineDataDir) {
        // Pick up to 3 well-spaced keyframes per video asset
        const chosenFrames = [];
        for (const fr of frames) {
          if (chosenFrames.length >= 3) break;
          const absFrame = path.join(contentEngineDataDir, String(fr.relative_path || ""));
          if (!fs.existsSync(absFrame)) continue;
          const tooClose = chosenFrames.some((c) => Math.abs((Number(c.start_ms) || 0) - (Number(fr.start_ms) || 0)) < 4500);
          if (!tooClose || chosenFrames.length === 0) chosenFrames.push({ ...fr, absFrame });
        }
        for (let idx = 0; idx < chosenFrames.length; idx++) {
          const fr = chosenFrames[idx];
          const fingerprint = sha(`ce|${row.asset_id}|${fr.derivative_id}`).slice(0, 24);
          if (blockedSet().has(fingerprint)) continue;
          const id = `lib_${fingerprint}`;
          const existing = store.assets.find((a) => a.id === id && a.cacheFile && fs.existsSync(a.cacheFile));
          if (existing) {
            attachSourceToExisting(existing, sourceId, fingerprint);
            if (!isSharpEnough(existing, "inline")) {
              if (reextractedCount < 120 && ffmpegPath && row.absolute_path && fs.existsSync(row.absolute_path)) {
                reextractedCount++;
                try {
                  const sec = Math.max(0, (Number(fr.start_ms) || 0) / 1000).toFixed(2);
                  await runFfmpeg(ffmpegPath, ["-y", "-v", "error", "-ss", sec, "-i", row.absolute_path, "-frames:v", "1", "-q:v", "1", existing.cacheFile], runExec);
                  const thumb = await makeThumbAsync(existing.cacheFile);
                  existing.width = thumb.width;
                  existing.height = thumb.height;
                  existing.previewDataUrl = thumb.dataUrl;
                  existing.lowRes = !isSharpEnough(existing, "inline");
                  existing.usableForArticle = !existing.lowRes;
                } catch {
                  existing.lowRes = true;
                  existing.usableForArticle = false;
                }
              } else {
                existing.lowRes = true;
                existing.usableForArticle = false;
              }
            }
            added.push(existing);
            continue;
          }
          let parsedTags = [];
          try { parsedTags = JSON.parse(fr.tags_json || "[]"); } catch {}
          const tags = [...new Set([baseLabel, ...(Array.isArray(parsedTags) ? parsedTags.map((t) => str(t, 20)) : [])].filter(Boolean))].slice(0, 5);
          const cachedJpg = path.join(libCacheDir, `${id}.jpg`);
          try {
            if (nativeImage && typeof nativeImage.createFromPath === "function") {
              const probe = nativeImage.createFromPath(fr.absFrame);
              if (!probe.isEmpty()) {
                const psz = probe.getSize();
                if (Math.max(psz.width, psz.height) < 1000 && row.absolute_path && fs.existsSync(row.absolute_path)) {
                  if (!fallbackFiles.includes(row.absolute_path)) fallbackFiles.push(row.absolute_path);
                  continue;
                }
              }
            }
            fs.copyFileSync(fr.absFrame, cachedJpg);
            if (fs.statSync(cachedJpg).size < MIN_VIDEO_FRAME_BYTES) { fs.unlinkSync(cachedJpg); continue; }
            const thumb = await makeThumbAsync(cachedJpg);
            const lowRes = Math.max(Number(thumb.width) || 0, Number(thumb.height) || 0) < 1000;
            added.push({
              id,
              fingerprint,
              sourceSig: fingerprint,
              clusterId: `ce_${row.asset_id}`,
              sourceIds: [sourceId],
              kind: "video_frame",
              isNoisyBucket: false,
              lowRes,
              usableForArticle: !lowRes,
              label: str(`${baseLabel}${chosenFrames.length > 1 ? `·画面${idx + 1}` : ""}`, 48),
              tags,
              visionIndexed: false,
              category: "other",
              visionSummary: "",
              visibleText: "",
              qualityScore: Math.max(5, Math.min(9, Math.round((Number(fr.quality_score) || 0.7) * 10))),
              width: thumb.width,
              height: thumb.height,
              previewDataUrl: thumb.dataUrl,
              cacheFile: cachedJpg,
              mtimeMs,
              createdAt: new Date(mtimeMs).toISOString()
            });
          } catch {}
        }
      } else if (row.absolute_path && fs.existsSync(row.absolute_path)) {
        fallbackFiles.push(row.absolute_path);
      }
    }

    if (fallbackFiles.length && added.length < MAX_PER_SOURCE) {
      await runWithConcurrency(fallbackFiles.slice(0, 120), 4, async (full) => {
        try {
          const st = await fsp.lstat(full);
          if (st.isFile() && st.size >= MIN_IMAGE_BYTES) {
            const list = await cacheLibraryAssetsForFile(full, st, path.dirname(full), sourceId);
            added.push(...list);
          }
        } catch {}
      });
    }

    if (!added.length) return publicSnapshot();
    const sourceRecord = {
      id: sourceId,
      kind: "main_library",
      path: "",
      label: sourceDisplayLabel("", "main_library"),
      isNetwork: false,
      online: true,
      count: added.length,
      scannedAt: new Date(clock()).toISOString()
    };
    store.sources = [sourceRecord, ...store.sources.filter((s) => s.id !== sourceId)];
    mergeAndPruneAssets(added, protectedIds);
    saveStore();
    if (autoVision) await indexUnanalyzedAssets({ maxBatches: 24, onPrivacyBlocked }).catch(() => {});
    return publicSnapshot();
  }

  async function repairAssetDimensions({ limit = 4000, thumbBudgetMs = 120_000 } = {}) {
    const start = Date.now();
    let repaired = 0;
    let thumbs = 0;
    let processed = 0;
    for (const a of store.assets) {
      if (repaired >= limit) break;
      if ((a.kind !== "photo" && a.kind !== "video_frame") || !a.cacheFile || !fs.existsSync(a.cacheFile)) continue;
      if (healPollutedDimensions(a)) {
        repaired++;
      }
      processed++;
      if (processed % 50 === 0) await new Promise((r) => setImmediate(r));
    }

    const needThumbs = store.assets
      .filter((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.previewDataUrl && a.cacheFile && fs.existsSync(a.cacheFile))
      .sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
    let thumbProcessed = 0;
    for (const a of needThumbs) {
      if (thumbs >= limit || Date.now() - start >= thumbBudgetMs) break;
      const t = await makeThumbAsync(a.cacheFile);
      if (t.dataUrl) {
        a.previewDataUrl = t.dataUrl;
        thumbs++;
      }
      if (!(Number(a.width) > 0 && Number(a.height) > 0) && t.width > 0 && t.height > 0) {
        a.width = t.width;
        a.height = t.height;
        repaired++;
      }
      thumbProcessed++;
      if (thumbProcessed % 50 === 0) await new Promise((r) => setImmediate(r));
    }

    if (repaired > 0 || thumbs > 0) saveStore();
    return { repaired, thumbs };
  }

  // Lightweight incremental probe before writing/planning: checks root + newest active subfolders within a tight time budget
  // so freshly dropped assets appear in articles without waiting for a full multi-TB manual rescan.
  async function quickSyncRecentFolders({ protectedIds = new Set(), budgetMs = 4500 } = {}) {
    const folderSources = store.sources.filter((s) => s.kind === "folder" && s.path);
    if (!folderSources.length) return { added: 0, online: 0 };
    const deadline = Date.now() + Math.max(1000, budgetMs);
    let totalAdded = 0;
    let onlineCount = 0;
    for (const src of folderSources) {
      if (Date.now() > deadline) break;
      try {
        await withTimeout(fsp.stat(src.path), Math.min(1800, ioTimeoutMs), "GEO_MEDIA_OFFLINE", "素材目录未连接");
        src.online = true;
        onlineCount++;
      } catch {
        src.online = false;
        continue;
      }
      const probeDirs = [src.path];
      try {
        const topEntries = await withTimeout(fsp.readdir(src.path, { withFileTypes: true }), Math.min(1800, ioTimeoutMs));
        const subInfos = [];
        for (const e of topEntries) {
          if (!e.isDirectory() || e.name.startsWith(".") || SENSITIVE_NAME.test(e.name) || IRRELEVANT_MEDIA_NAME.test(e.name) || NOISY_BUCKET_NAME.test(e.name)) continue;
          if (Date.now() > deadline) break;
          const fullSub = path.join(src.path, e.name);
          try {
            const st = await withTimeout(fsp.lstat(fullSub), 800);
            if (!st.isSymbolicLink() && st.isDirectory()) subInfos.push({ path: fullSub, mtimeMs: st.mtimeMs || 0 });
          } catch {}
        }
        subInfos.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const sub of subInfos.slice(0, 8)) probeDirs.push(sub.path);
      } catch {}

      const newFiles = [];
      for (const d of probeDirs) {
        if (Date.now() > deadline) break;
        let entries;
        try { entries = await withTimeout(fsp.readdir(d, { withFileTypes: true }), 1200); } catch { continue; }
        for (const e of entries) {
          if (Date.now() > deadline) break;
          if (!e.isFile() || e.name.startsWith(".") || SENSITIVE_NAME.test(e.name) || IRRELEVANT_MEDIA_NAME.test(e.name)) continue;
          if (!IMAGE_EXT.test(e.name) && !VIDEO_EXT.test(e.name)) continue;
          const full = path.join(d, e.name);
          try {
            const st = await withTimeout(fsp.lstat(full), 800);
            if (st.isSymbolicLink() || !st.isFile() || st.size < MIN_IMAGE_BYTES) continue;
            const sig = sha(`${full.toLowerCase()}|${st.size}|${Math.floor(st.mtimeMs)}`).slice(0, 24);
            if (!findBySourceSig(sig).length) newFiles.push({ full, st });
          } catch {}
        }
      }
      newFiles.sort((a, b) => (b.st.mtimeMs || 0) - (a.st.mtimeMs || 0));
      const added = [];
      for (const item of newFiles.slice(0, 12)) {
        if (Date.now() > deadline) break;
        try {
          const items = await cacheLibraryAssetsForFile(item.full, item.st, src.path, src.id);
          added.push(...items);
        } catch {}
      }
      if (added.length) {
        mergeAndPruneAssets(added, protectedIds);
        totalAdded += added.length;
      }
    }
    if (totalAdded > 0) saveStore();
    return { added: totalAdded, online: onlineCount };
  }

  async function refreshAllSources({ protectedIds = new Set(), autoVision = true, onPrivacyBlocked = null } = {}) {
    const folderSources = store.sources.filter((s) => s.kind === "folder" && s.path);
    if (!folderSources.length && !contentEngineDbPath) throw fail("GEO_MEDIA_FOLDER_REQUIRED", "请先关联至少一个本地或网盘素材文件夹。");
    for (const src of folderSources) {
      try {
        await scanFolder(src.path, { protectedIds, autoVision: false, onPrivacyBlocked });
      } catch {
        src.online = false;
      }
    }
    if (contentEngineDbPath && fs.existsSync(contentEngineDbPath) && (store.sources.some((s) => s.kind === "main_library") || !folderSources.length)) {
      await syncContentEngineLibrary({ protectedIds, autoVision: false, onPrivacyBlocked }).catch(() => {});
    }
    await repairAssetDimensions().catch(() => {});
    saveStore();
    if (autoVision) await indexUnanalyzedAssets({ maxBatches: 24, onPrivacyBlocked }).catch(() => {});
    return publicSnapshot();
  }

  function removeSource(sourceId, { protectedIds = new Set() } = {}) {
    const id = str(sourceId, 80);
    store.sources = store.sources.filter((s) => s.id !== id);
    store.notes = (store.notes || []).filter((n) => n.sourceId !== id);
    if (!store.sources.some((s) => s.kind === "folder")) {
      store.evolution = { historicalFoundation: [], recentFocus: [] };
    }
    const activeIds = activeSourceIdSet();
    store.assets = store.assets.filter((asset) => {
      if (!Array.isArray(asset.sourceIds) || !asset.sourceIds.includes(id)) return true;
      asset.sourceIds = asset.sourceIds.filter((s) => s !== id);
      if (isActiveLibraryAsset(asset, activeIds) || protectedIds.has(asset.id)) return true;
      return false;
    });
    const remainingActiveIds = new Set(store.assets.filter((a) => isActiveLibraryAsset(a, activeIds)).map((a) => a.id));
    if (Array.isArray(store.curatedAssetIds)) {
      store.curatedAssetIds = store.curatedAssetIds.filter((cid) => remainingActiveIds.has(cid));
    }
    gcOrphanedLibCache();
    saveStore();
    return publicSnapshot();
  }

  // Volcengine Ark multimodal batch vision indexing (4 thumbnails/batch, 4-way concurrency, thinking disabled, 60s timeout).
  async function indexUnanalyzedAssets({ maxBatches = 24, manual = false, onPrivacyBlocked = null } = {}) {
    if (!gatewayClient || typeof gatewayClient.fetch !== "function" || !gatewayClient.isEnabled?.()) {
      if (manual) throw fail("GEO_VISION_UNAVAILABLE", "云端视觉建档服务当前未启用，已使用目录标签匹配配图。");
      return { indexed: 0, blocked: 0 };
    }
    await gatewayClient.initialize();
    const caps = gatewayClient.status()?.capabilities || {};
    if (caps.volcengine_ark !== true) {
      if (manual) throw fail("GEO_VISION_UNAVAILABLE", "当前网关未开启视觉理解能力，已使用目录标签匹配配图。");
      return { indexed: 0, blocked: 0 };
    }

    const activeIds = activeSourceIdSet();
    const neverIndexed = store.assets.filter((a) => (
      isActiveLibraryAsset(a, activeIds)
      && !a.visionIndexed
      && a.previewDataUrl
      && SAFE_IMAGE_DATA_URL.test(a.previewDataUrl)
      && (manual || a.visionState !== "outcome_unknown")
    ));
    // Stratified re-audit: only re-audit legacy video_frames (< v4) that are still marked usable; never bulk re-bill already-indexed legacy photos.
    const legacyVideoFrames = store.assets
      .filter((a) => (
        a.kind === "video_frame"
        && isActiveLibraryAsset(a, activeIds)
        && a.visionIndexed
        && (Number(a.visionAuditVersion) || 0) < CURRENT_VISION_AUDIT_VERSION
        && a.usableForArticle !== false
        && a.previewDataUrl
        && SAFE_IMAGE_DATA_URL.test(a.previewDataUrl)
        && (manual || a.visionState !== "outcome_unknown")
      ))
      .sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
    if (!neverIndexed.length && !legacyVideoFrames.length) return { indexed: 0, blocked: 0 };

    // Round-robin across subfolders for never-indexed assets, followed by legacy video_frames.
    const groups = new Map();
    for (const a of neverIndexed) {
      const sub = (a.tags || [])[1] || (a.tags || [])[0] || "root";
      if (!groups.has(sub)) groups.set(sub, []);
      groups.get(sub).push(a);
    }
    for (const arr of groups.values()) arr.sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
    const pending = [];
    const buckets = [...groups.values()];
    let addedInRound = true;
    for (let round = 0; addedInRound; round++) {
      addedInRound = false;
      for (const b of buckets) {
        if (round < b.length) {
          pending.push(b[round]);
          addedInRound = true;
        }
      }
    }
    for (const vf of legacyVideoFrames) pending.push(vf);

    const batches = [];
    for (let b = 0; b < maxBatches; b++) {
      const slice = pending.slice(b * VISION_BATCH_SIZE, (b + 1) * VISION_BATCH_SIZE);
      if (!slice.length) break;
      batches.push(slice);
    }

    let indexedCount = 0;
    let totalBlocked = 0;
    let encounteredFailure = false;
    let promptVer = CURRENT_VISION_AUDIT_VERSION;

    const callVisionBatch = async (batch) => {
      const content = [
        ...batch.map((asset) => ({ type: "image_url", image_url: { url: asset.previewDataUrl } })),
        { type: "text", text: `${promptRef("geo.vision_index", promptVer)}\n共 ${batch.length} 张图片（index 0 到 ${batch.length - 1}）。` }
      ];
      return withBillingFeature("geo", () => gatewayClient.fetch(gatewayClient.url("/volcengine/ark/chat/completions"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        timeoutMs: 60_000,
        body: JSON.stringify({
          model: VISION_MODEL,
          thinking: { type: "disabled" },
          max_tokens: 1400,
          messages: [{ role: "user", content }]
        })
      }));
    };

    await runWithConcurrency(batches, 4, async (batch) => {
      let res;
      try {
        res = await callVisionBatch(batch);
        while (!res.ok && res.status === 400 && promptVer > 1) {
          const errText = await res.clone?.().text?.().catch(() => "") || await res.text().catch(() => "");
          if (!/prompt_unknown/i.test(errText)) break;
          promptVer -= 1;
          res = await callVisionBatch(batch);
        }
      } catch {
        for (const item of batch) item.visionState = "outcome_unknown";
        encounteredFailure = true;
        return;
      }
      if (!res.ok) {
        if (res.status >= 500 || res.status === 408) {
          for (const item of batch) item.visionState = "outcome_unknown";
        }
        encounteredFailure = true;
        return;
      }
      const payload = await res.json().catch(() => null);
      const choice = payload?.choices?.[0];
      if (choice?.finish_reason === "length") {
        for (const item of batch) item.visionState = "outcome_unknown";
        encounteredFailure = true;
        return;
      }
      const parsed = parseModelJsonObject(choice?.message?.content);
      if (!parsed) {
        for (const item of batch) item.visionState = "outcome_unknown";
        encounteredFailure = true;
        return;
      }
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      const batchBlocked = [];
      for (const row of items) {
        const idx = Number(row?.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length) continue;
        const target = batch[idx];
        if (row?.containsSensitivePrivacy === true) {
          if (target.fingerprint && !store.blockedFingerprints.includes(target.fingerprint)) {
            store.blockedFingerprints.push(target.fingerprint);
          }
          batchBlocked.push(target.id);
          try { if (target.cacheFile && fs.existsSync(target.cacheFile)) fs.unlinkSync(target.cacheFile); } catch {}
          store.assets = store.assets.filter((a) => a.id !== target.id);
          if (Array.isArray(store.curatedAssetIds)) {
            store.curatedAssetIds = store.curatedAssetIds.filter((cid) => cid !== target.id);
          }
          continue;
        }
        const cat = VISION_CATEGORIES.has(String(row?.category || "")) ? String(row.category) : "other";
        const summary = withoutPromptTokens(str(row?.summary, 80));
        const visText = withoutPromptTokens(str(row?.visibleText, 60));
        const rawQScore = Math.max(1, Math.min(10, Math.round(Number(row?.qualityScore) || 7)));
        const clusterTag = withoutPromptTokens(str(row?.sceneClusterTag, 20));
        const shotStyle = ["clean_photo", "product_card", "video_with_subs", "posed_checkin", "back_or_blurry"].includes(String(row?.shotStyle || ""))
          ? String(row.shotStyle)
          : "";
        const subjectClarity = ["sharp", "acceptable", "blurry_or_occluded"].includes(String(row?.subjectClarity || ""))
          ? String(row.subjectClarity)
          : "";
        const humanDemeanor = ["no_people", "natural", "awkward_freeze"].includes(String(row?.humanDemeanor || ""))
          ? String(row.humanDemeanor)
          : "";
        const commercialCompliance = ["clean", "minor_clutter", "unprofessional"].includes(String(row?.commercialCompliance || ""))
          ? String(row.commercialCompliance)
          : "";
        const sceneFraming = ["clean_scene", "product_card", "posed_checkin", "video_overlay"].includes(String(row?.sceneFraming || ""))
          ? String(row.sceneFraming)
          : "";
        const hasAuditFields = Boolean(subjectClarity || humanDemeanor || commercialCompliance || sceneFraming);
        const qScore = (humanDemeanor === "awkward_freeze" || commercialCompliance === "unprofessional")
          ? Math.min(rawQScore, 4)
          : rawQScore;
        const hasBorderPadding = row?.hasBorderPadding === true;
        const rejectByStyle = shotStyle === "video_with_subs" || shotStyle === "back_or_blurry" || hasBorderPadding;
        const rejectByAudit = subjectClarity === "blurry_or_occluded"
          || humanDemeanor === "awkward_freeze"
          || commercialCompliance === "unprofessional"
          || sceneFraming === "video_overlay";
        const usable = row?.usableForArticle !== false && qScore >= 6 && !rejectByStyle && !rejectByAudit;
        const effectiveAuditVer = (promptVer >= CURRENT_VISION_AUDIT_VERSION || hasAuditFields) ? CURRENT_VISION_AUDIT_VERSION : promptVer;
        Object.assign(target, {
          visionIndexed: true,
          visionState: "completed",
          visionAuditVersion: effectiveAuditVer,
          category: cat,
          usableForArticle: usable,
          ...(shotStyle ? { shotStyle } : {}),
          ...(hasAuditFields ? { audit: { subjectClarity, humanDemeanor, commercialCompliance, sceneFraming } } : {}),
          ...(hasBorderPadding ? { hasBorderPadding: true } : {}),
          ...(clusterTag ? { semanticClusterKey: `${cat}_${clusterTag}` } : {}),
          visionSummary: summary,
          visibleText: visText,
          qualityScore: qScore,
          label: summary ? str(summary, 30) : target.label
        });
        const rotDeg = Number(row?.rotationClockwise);
        if ([90, 180, 270].includes(rotDeg) && target.cacheFile) {
          await rotateAsset(target.id, rotDeg).catch(() => {});
        }
        indexedCount++;
      }
      if (batchBlocked.length) {
        totalBlocked += batchBlocked.length;
        if (typeof onPrivacyBlocked === "function") {
          try { onPrivacyBlocked(batchBlocked); } catch {}
        }
      }
    });
    saveStore();

    if (manual && encounteredFailure && indexedCount === 0 && totalBlocked === 0) {
      throw fail("GEO_VISION_FAILED", "这次视觉看图建档未完成，已完成的部分已保存，请稍后再试。");
    }
    return { indexed: indexedCount, blocked: totalBlocked };
  }

  function isSharpEnough(asset, role = "inline") {
    const w = Number(asset?.width) || 0;
    const h = Number(asset?.height) || 0;
    if (role === "hero") return w >= 1200 && h > 0 && w >= Math.round(h * 1.15) && !hasHeavySubtitleOverlay(asset);
    if (w === 0 && h === 0) return true;
    return Math.max(w, h) >= 1000;
  }

  function shotKeyOf(assetOrId) {
    if (!assetOrId) return "";
    const a = typeof assetOrId === "string" ? store.assets.find((x) => x.id === assetOrId) : assetOrId;
    if (!a) return typeof assetOrId === "string" ? assetOrId : "";
    return a.clusterId || a.sourceSig || a.id;
  }

  function eligibleLibraryAssets(excludedAssetIds = null, { role = "inline" } = {}) {
    const activeIds = activeSourceIdSet();
    const base = store.assets.filter((a) => {
      if (!isActiveLibraryAsset(a, activeIds)) return false;
      if (!a.cacheFile || !fs.existsSync(a.cacheFile)) return false;
      if (a.usableForArticle === false || a.lowRes) return false;
      const w = Number(a.width) || 0;
      const h = Number(a.height) || 0;
      // Exclude extreme long-scroll e-commerce detail strips & tiny stickers.
      if (w > 0 && h > 0) {
        if (h > w * 2.15 || w > h * 2.8) return false;
        if (Math.max(w, h) < 500) return false;
      }
      if (!isSharpEnough(a, role)) return false;
      if (a.category === "irrelevant") return false;
      if (IRRELEVANT_MEDIA_NAME.test(`${a.label || ""} ${(a.tags || []).join(" ")}`)) return false;
      if ((a.qualityScore ?? 5) < 5) return false;
      if (excludedAssetIds && excludedAssetIds.has(a.id)) return false;
      return true;
    });
    const clean = base.filter((a) => !a.isNoisyBucket && !hasHeavySubtitleOverlay(a));
    return clean.length > 0 ? clean : base;
  }

  function clusterKeyOf(a) {
    return a.semanticClusterKey || a.clusterId || a.id;
  }

  function eligibleCuratedAssets(excludedAssetIds = null) {
    const curIds = getCuratedAssetIds();
    if (!curIds.length) return [];
    const activeIds = activeSourceIdSet();
    const byId = new Map(store.assets.map((a) => [a.id, a]));
    const out = [];
    for (const cid of curIds) {
      if (excludedAssetIds && excludedAssetIds.has(cid)) continue;
      const a = byId.get(cid);
      if (!isActiveLibraryAsset(a, activeIds)) continue;
      if (!a.cacheFile || !fs.existsSync(a.cacheFile)) continue;
      healPollutedDimensions(a);
      const w = Number(a.width) || 0;
      const h = Number(a.height) || 0;
      if (w > 0 && h > 0) {
        if (h > w * 2.15 || w > h * 2.8) continue;
        if (Math.max(w, h) < 200) continue;
      }
      out.push(a);
    }
    return out;
  }

  // Pre-writing Multimodal Retrieval:
  // Priority: topic-specific preferredAssetIds > global Curated Pool (LRU low-frequency rotation) > v4-governed general library.
  function retrievePhotosForQuestion({
    questionText = "",
    intentGroup = "场景",
    limit = 5,
    usedAssetCounts = new Map(),
    batchCuratedUseCounts = null,
    excludedAssetIds = null,
    excludedClusterIds = null,
    excludedShotKeys = null,
    avoidHeroAssetIds = null,
    strictTopicMatch = false,
    preferredAssetIds = null
  } = {}) {
    const curSet = curatedSet();
    const curatedPool = eligibleCuratedAssets(excludedAssetIds);
    const pool = eligibleLibraryAssets(excludedAssetIds);
    if (!curatedPool.length && !pool.length) return [];
    const avoidHeroSet = avoidHeroAssetIds instanceof Set
      ? avoidHeroAssetIds
      : (Array.isArray(avoidHeroAssetIds) ? new Set(avoidHeroAssetIds.filter(Boolean)) : null);

    const nowMs = clock();
    const DAY_MS = 86_400_000;
    const hasAnyVisionIndexed = pool.some((a) => a.visionIndexed);
    const preferredByGroup = {
      本地: ["showroom", "classroom", "handson", "signing"],
      选购: ["showroom", "product", "site_operation", "handson"],
      价格: ["showroom", "site_operation", "classroom", "signing"],
      售后: ["handson", "classroom", "product", "site_operation"],
      场景: ["site_operation", "showroom", "product", "handson"],
      大词: ["showroom", "signing", "classroom", "handson"]
    };
    const prefCats = preferredByGroup[intentGroup] || preferredByGroup["场景"];
    const { domainTerms, bigrams, alphaTokens } = extractChineseSearchTerms(questionText);
    const wantsAgvOrSigning = /AGV|合作|签约|加盟|配送/iu.test(questionText);
    const primaryEquipTerms = domainTerms.filter((kw) => /无人机|高空|幕墙|洗地机|扫地机|清扫车|驾驶式|手推式|割草|机器狗/u.test(kw));
    const specificEquipTerms = primaryEquipTerms.length
      ? primaryEquipTerms
      : domainTerms.filter((kw) => /培训|展厅|实训|短视频/u.test(kw));
    const asksAerialDrone = primaryEquipTerms.includes("无人机") || /无人机|飞手|高空清洗|幕墙清洗/u.test(questionText);
    const prefSet = preferredAssetIds instanceof Set ? preferredAssetIds : (Array.isArray(preferredAssetIds) ? new Set(preferredAssetIds) : null);

    const chosen = [];
    const catCounts = new Map();
    const usedIdsInArticle = new Set();
    const usedClustersInArticle = new Set();
    const usedShotKeysInArticle = new Set();
    const usedBurstKeysInArticle = new Set();
    const burstKeyOf = (a) => {
      if (a.userTopicUpload) return "";
      const ts = Number(a.capturedTs) || Number(a.mtimeMs) || 0;
      if (!ts) return "";
      const folderTag = `${(a.tags || []).join("/")}|${a.label || ""}`;
      return `${folderTag}@${Math.floor(ts / 600_000)}`;
    };

    // Tier 1: Explicit topic/preferred assets first (bypassing burst dedup so user/topic-locked siblings are kept).
    if (prefSet && prefSet.size > 0) {
      const activeIds = activeSourceIdSet();
      const prefCandidates = store.assets
        .filter((a) => prefSet.has(a.id) && !(excludedAssetIds && excludedAssetIds.has(a.id)) && isActiveLibraryAsset(a, activeIds) && a.cacheFile && fs.existsSync(a.cacheFile));
      for (const a of prefCandidates) healPollutedDimensions(a);
      prefCandidates.sort((a, b) => {
        const sa = isSharpEnough(a, "hero") ? 2 : (a.width >= a.height ? 1 : 0);
        const sb = isSharpEnough(b, "hero") ? 2 : (b.width >= b.height ? 1 : 0);
        return sb - sa;
      });
      for (const winner of prefCandidates) {
        if (chosen.length >= limit) break;
        if (usedIdsInArticle.has(winner.id)) continue;
        chosen.push(winner);
        usedIdsInArticle.add(winner.id);
        usedClustersInArticle.add(clusterKeyOf(winner));
        usedShotKeysInArticle.add(shotKeyOf(winner));
        const cKey = winner.category || "other";
        catCounts.set(cKey, (catCounts.get(cKey) || 0) + 1);
      }
    }

    const hasHeroActionAppeal = (a, hayText) => (
      (Number(a.width) || 0) >= (Number(a.height) || 0)
      && a.audit?.humanDemeanor !== "awkward_freeze"
      && (a.audit?.humanDemeanor === "natural" || a.category === "handson" || a.category === "showroom" || /人群|围观|实操|体验|试机|讲解|实训|展厅/u.test(hayText))
    );

    // Tier 2: User Curated Pool next (fills remaining slots via LRU low-frequency rotation).
    if (chosen.length < limit && curatedPool.length > 0) {
      const curRemaining = curatedPool.slice();
      const pickCuratedOne = (enforceShotKey) => {
        const wantLandscapeHero = chosen.length === 0;
        const hasFreshCuratedHero = wantLandscapeHero && Boolean(avoidHeroSet?.size)
          && curRemaining.some((x) => !usedIdsInArticle.has(x.id) && !avoidHeroSet.has(x.id));
        let bestIdx = -1;
        let bestScore = -Infinity;
        for (let i = 0; i < curRemaining.length; i++) {
          const a = curRemaining[i];
          if (usedIdsInArticle.has(a.id)) continue;
          if (hasFreshCuratedHero && avoidHeroSet.has(a.id)) continue;
          const sKey = shotKeyOf(a);
          if (enforceShotKey && usedShotKeysInArticle.has(sKey)) continue;
          const histUses = Number(usedAssetCounts?.get?.(a.id)) || 0;
          const batchUses = Number(batchCuratedUseCounts?.get?.(a.id)) || 0;
          const effUses = histUses + batchUses * 2;
          let score = -effUses * 120;
          const hay = `${a.visionSummary || ""} ${a.visibleText || ""} ${(a.tags || []).join(" ")} ${a.label || ""}`.trim();
          if (wantLandscapeHero) {
            if (isSharpEnough(a, "hero")) score += 45;
            else if (a.width > a.height) score += 18;
            else score -= 15;
            if (hasHeroActionAppeal(a, hay)) score += 18;
          }
          let termBonus = 0;
          for (const kw of domainTerms) if (hay.includes(kw)) termBonus += 12;
          score += Math.min(36, termBonus);
          let bgBonus = 0;
          for (const bg of bigrams) if (hay.includes(bg)) bgBonus += 3;
          score += Math.min(15, bgBonus);
          for (const tok of alphaTokens) if (hay.toLowerCase().includes(tok.toLowerCase())) score += 8;
          const catRank = prefCats.indexOf(a.category || "other");
          if (catRank >= 0) score += (4 - catRank) * 4;
          score -= (catCounts.get(a.category || "other") || 0) * 20;
          score += subjectMismatchPenalty(questionText, hay) * 0.15;
          if (score > bestScore) { bestScore = score; bestIdx = i; }
        }
        return bestIdx;
      };
      while (chosen.length < limit && curRemaining.length > 0) {
        let bestIdx = pickCuratedOne(true);
        if (bestIdx < 0) bestIdx = pickCuratedOne(false);
        if (bestIdx < 0) break;
        const [winner] = curRemaining.splice(bestIdx, 1);
        chosen.push(winner);
        usedIdsInArticle.add(winner.id);
        usedClustersInArticle.add(clusterKeyOf(winner));
        usedShotKeysInArticle.add(shotKeyOf(winner));
        const cKey = winner.category || "other";
        catCounts.set(cKey, (catCounts.get(cKey) || 0) + 1);
      }
    }

    const remaining = pool.filter((a) => !usedIdsInArticle.has(a.id));
    const isLegacyVideoFrame = (a) => a.kind === "video_frame" && (Number(a.visionAuditVersion) || 0) < CURRENT_VISION_AUDIT_VERSION;

    const pickOne = (enforceClusterExclusion, allowSameBurstIfStarved = false) => {
      const wantLandscapeHero = chosen.length === 0;
      const hasNonLegacyHero = wantLandscapeHero && remaining.some((x) => !usedIdsInArticle.has(x.id) && !isLegacyVideoFrame(x) && isSharpEnough(x, "hero"));
      const hasAnyRealPhoto = wantLandscapeHero && remaining.some((x) => !usedIdsInArticle.has(x.id) && x.kind === "photo");
      const hasFreshLibHero = wantLandscapeHero && Boolean(avoidHeroSet?.size)
        && remaining.some((x) => !usedIdsInArticle.has(x.id) && !avoidHeroSet.has(x.id) && !(isLegacyVideoFrame(x) && !prefSet?.has(x.id) && !curSet.has(x.id) && (hasNonLegacyHero || hasAnyRealPhoto)));
      let bestIdx = -1, bestScore = -Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const a = remaining[i];
        if (usedIdsInArticle.has(a.id)) continue;
        if (hasFreshLibHero && avoidHeroSet.has(a.id)) continue;
        const cKey = clusterKeyOf(a);
        const sKey = shotKeyOf(a);
        const bKey = burstKeyOf(a);
        if (usedShotKeysInArticle.has(sKey)) continue;
        if (usedClustersInArticle.has(cKey)) {
          if (!allowSameBurstIfStarved || cKey.startsWith("vid_")) continue;
        }
        if (bKey && usedBurstKeysInArticle.has(bKey) && !allowSameBurstIfStarved) continue;
        if (enforceClusterExclusion && (excludedClusterIds?.has(cKey) || excludedShotKeys?.has(sKey))) continue;

        const visionHay = `${a.visionSummary || ""} ${a.visibleText || ""}`.trim();
        const folderHay = `${(a.tags || []).join(" ")} ${a.label || ""}`.trim();
        const hasVision = Boolean(a.visionIndexed && visionHay);
        const visionPenalty = hasVision ? subjectMismatchPenalty(questionText, visionHay) : 0;
        const effectiveHay = hasVision
          ? (visionPenalty < 0 ? visionHay : `${visionHay} ${folderHay}`)
          : `${visionHay} ${folderHay}`;
        const mismatchPenalty = hasVision ? visionPenalty : subjectMismatchPenalty(questionText, effectiveHay);
        const isPreferred = Boolean(prefSet?.has(a.id));
        const isCurated = curSet.has(a.id);
        const isJunkOrSpec = JUNK_OR_SPEC_MEDIA_RE.test(`${visionHay} ${folderHay}`);

        // Legacy un-audited video_frames (< v4) are forbidden from winning hero whenever any real photo or v4-audited hero candidate exists.
        if (wantLandscapeHero && isLegacyVideoFrame(a) && !isPreferred && !isCurated && (hasNonLegacyHero || hasAnyRealPhoto)) {
          continue;
        }

        if (strictTopicMatch && !isPreferred) {
          if (isJunkOrSpec) continue;
          if (mismatchPenalty < -80) continue;
          if (asksAerialDrone && hasVision && !a.userTopicUpload) {
            if (!/无人机|飞手|旋翼|飞行|高空|幕墙|外墙/iu.test(visionHay)) continue;
          }
          const matchedSpecific = specificEquipTerms.length
            ? specificEquipTerms.some((kw) => effectiveHay.includes(kw))
            : (domainTerms.some((kw) => effectiveHay.includes(kw)) || bigrams.some((bg) => effectiveHay.includes(bg)));
          if ((specificEquipTerms.length || domainTerms.length || bigrams.length) && !matchedSpecific) continue;
        }

        const qScore = Number(a.qualityScore) || 5;
        let score = qScore * 5;
        if (hasAnyVisionIndexed) {
          if (hasVision) score += 45;
          else if (!isPreferred) score -= 35;
        }
        if (isPreferred) score += 220;
        if (isJunkOrSpec && !isPreferred) score -= 140;
        if (hasHeavySubtitleOverlay(a)) score -= 70;
        if (a.isNoisyBucket) score -= 45;
        if (/第一天|第二天|第三天|第[123]天|森妮拍摄|实操|探厂|试机/u.test(folderHay)) score += 16;
        if (/矩阵图/u.test(folderHay)) score -= 22;

        const assetTs = Number(a.capturedTs) || Number(a.mtimeMs) || 0;
        const ageDays = assetTs > 0 ? Math.max(0, (nowMs - assetTs) / DAY_MS) : 999;
        if (ageDays <= 45) score += 85;
        else if (ageDays <= 120) score += 25;
        else score -= 45;

        const priorUses = Number(usedAssetCounts?.get?.(sKey)) || Number(usedAssetCounts?.get?.(a.id)) || 0;
        if (priorUses > 0 && !isPreferred) {
          if (ageDays <= 60 && qScore >= 7) {
            if (priorUses === 1) score -= 32;
            else if (priorUses === 2) score -= 70;
            else score -= 70 + (priorUses - 2) * 240;
          } else {
            score -= priorUses * 140;
          }
        }
        if (excludedClusterIds?.has(cKey) || excludedShotKeys?.has(sKey)) score -= 35;

        const catRank = prefCats.indexOf(a.category || "other");
        if (catRank >= 0) score += (4 - catRank) * 8;
        const usedCat = catCounts.get(a.category || "other") || 0;
        score -= usedCat * 22;

        for (const kw of domainTerms) if (effectiveHay.includes(kw)) score += 22;
        for (const bg of bigrams) if (effectiveHay.includes(bg)) score += 6;
        for (const tok of alphaTokens) if (effectiveHay.toLowerCase().includes(tok.toLowerCase())) score += 14;
        if (!hasVision || visionPenalty >= 0) {
          for (const tag of a.tags || []) if (tag.length >= 2 && questionText.includes(tag)) score += 16;
        }
        score += mismatchPenalty;
        if (!wantsAgvOrSigning && /AGV|签约|握手|合影|配送机器人/iu.test(effectiveHay)) score -= 40;
        if (wantLandscapeHero) {
          if (isSharpEnough(a, "hero")) score += 55;
          else if (a.width > a.height) score += 15;
          else score -= 35;
          if (!isLegacyVideoFrame(a) && hasHeroActionAppeal(a, effectiveHay)) score += 20;
        }
        if (a.kind === "video_frame" && !isPreferred && !isCurated) {
          score -= 35;
          if (isLegacyVideoFrame(a)) score -= 50;
        }
        if (strictTopicMatch && !isPreferred && score < 25) continue;
        if (score > bestScore) { bestScore = score; bestIdx = i; }
      }
      return bestIdx;
    };

    while (chosen.length < limit && remaining.length > 0) {
      let bestIdx = pickOne(true);
      if (bestIdx < 0) bestIdx = pickOne(false);
      if (bestIdx < 0 && chosen.length < Math.min(2, limit)) bestIdx = pickOne(false, true);
      if (bestIdx < 0) break;
      const [winner] = remaining.splice(bestIdx, 1);
      chosen.push(winner);
      usedIdsInArticle.add(winner.id);
      usedClustersInArticle.add(clusterKeyOf(winner));
      usedShotKeysInArticle.add(shotKeyOf(winner));
      const winBurst = burstKeyOf(winner);
      if (winBurst) usedBurstKeysInArticle.add(winBurst);
      const cKey = winner.category || "other";
      catCounts.set(cKey, (catCounts.get(cKey) || 0) + 1);
    }

    return chosen.map((a) => {
      const capTs = Number(a.capturedTs) || Number(a.mtimeMs) || 0;
      const isRecentAsset = capTs > 0 && (nowMs - capTs) <= 60 * DAY_MS;
      const capDate = isRecentAsset ? (a.capturedAt || new Date(capTs).toISOString().slice(0, 10)) : "";
      const visionVerified = Boolean(a.visionIndexed && a.visionSummary);
      const rawSummary = visionVerified
        ? withoutPromptTokens(stripStaleArchiveDates(a.visionSummary, nowMs))
        : `${withoutPromptTokens(stripStaleArchiveDates(a.label || "现场实拍", nowMs))}（未做视觉建档，图注请勿编造具体机械部件细节）`;
      return {
        refId: a.id,
        clusterId: clusterKeyOf(a),
        shotKey: shotKeyOf(a),
        mediaKind: a.kind === "video_frame" ? "视频关键帧" : "实拍照片",
        category: CATEGORY_LABELS[a.category] || "实拍画面",
        visionVerified,
        summary: rawSummary,
        visibleText: withoutPromptTokens(stripStaleArchiveDates(a.visibleText || "", nowMs)),
        capturedDate: capDate,
        dateConfidence: a.dateConfidence || "low",
        uploadedDate: a.mtimeMs && (nowMs - Number(a.mtimeMs)) <= 35 * DAY_MS ? new Date(a.mtimeMs).toISOString().slice(0, 10) : "",
        width: Number(a.width) || 0,
        height: Number(a.height) || 0,
        orientation: a.width && a.height ? (a.width >= a.height ? "横版" : "竖版") : "常规"
      };
    });
  }

  // Batch-level media allocation: curated pool rotates via LRU across articles (never hard-excluded across batch);
  // same-question multi-platform requests automatically stagger hero (first) photos so sibling platform articles don't collide on cover;
  // non-curated library slots keep strict disjoint batch deduplication.
  function allocateBatchMediaPools(requests = [], { recentUsedAssetCounts = new Map(), hardExcludeAssetIds = null, photosPerArticle = 4, avoidHeroAssetIds = null } = {}) {
    const curSet = curatedSet();
    const batchLockedAssetIds = new Set([...(hardExcludeAssetIds || [])].filter((id) => !curSet.has(id)));
    const batchLockedClusterIds = new Set();
    const batchLockedShotKeys = new Set();
    const batchCuratedUseCounts = new Map();
    const heroIdsByQuestion = new Map();
    const baseAvoidHeroes = avoidHeroAssetIds instanceof Set
      ? [...avoidHeroAssetIds]
      : (Array.isArray(avoidHeroAssetIds) ? avoidHeroAssetIds : []);
    return requests.map((req) => {
      const qKey = str(req?.questionText || "", 200).toLowerCase();
      const reqAvoidHero = new Set([
        ...baseAvoidHeroes,
        ...(Array.isArray(req?.avoidHeroAssetIds) ? req.avoidHeroAssetIds : (req?.avoidHeroAssetIds instanceof Set ? [...req.avoidHeroAssetIds] : [])),
        ...(qKey && heroIdsByQuestion.has(qKey) ? heroIdsByQuestion.get(qKey) : [])
      ]);
      const photos = retrievePhotosForQuestion({
        questionText: req?.questionText || "",
        intentGroup: req?.intentGroup || "场景",
        limit: photosPerArticle,
        usedAssetCounts: recentUsedAssetCounts,
        batchCuratedUseCounts,
        excludedAssetIds: batchLockedAssetIds,
        excludedClusterIds: batchLockedClusterIds,
        excludedShotKeys: batchLockedShotKeys,
        avoidHeroAssetIds: reqAvoidHero
      });
      if (qKey && photos[0]?.refId) {
        if (!heroIdsByQuestion.has(qKey)) heroIdsByQuestion.set(qKey, new Set());
        heroIdsByQuestion.get(qKey).add(photos[0].refId);
      }
      for (const p of photos) {
        if (curSet.has(p.refId)) {
          batchCuratedUseCounts.set(p.refId, (batchCuratedUseCounts.get(p.refId) || 0) + 1);
        } else {
          batchLockedAssetIds.add(p.refId);
          if (p.clusterId) batchLockedClusterIds.add(p.clusterId);
          if (p.shotKey) batchLockedShotKeys.add(p.shotKey);
        }
      }
      return photos;
    });
  }

  function getEvolutionDigest() {
    const nowMs = clock();
    const activeIds = activeSourceIdSet();
    const libAssets = store.assets
      .filter((a) => isActiveLibraryAsset(a, activeIds) && !a.isNoisyBucket)
      .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    const latestVisualHighlights = [...new Set(
      libAssets.slice(0, 12)
        .map((a) => withoutPromptTokens(stripStaleArchiveDates(a.visionSummary || (a.tags || []).slice(-2).join("·") || a.label, nowMs)))
        .filter((s) => s && s.length >= 3 && !IRRELEVANT_MEDIA_NAME.test(s) && !/^DJI_?\d+$/iu.test(s))
    )].slice(0, 8);
    const notesDigest = (store.notes || [])
      .filter((n) => n && isValidBusinessNoteText(n.title, n.snippet))
      .slice(0, 5)
      .map((n) => ({
        标题: withoutPromptTokens(str(stripStaleArchiveDates(n.title, nowMs), 40)),
        要点: withoutPromptTokens(str(n.snippet, 360))
      }));
    const cleanTopics = (arr) => [...new Set((arr || [])
      .map((s) => withoutPromptTokens(stripStaleArchiveDates(s, nowMs)))
      .filter((s) => s && s.length >= 3 && !IRRELEVANT_MEDIA_NAME.test(s) && !SENSITIVE_NAME.test(s) && !/^(?:DJI|IMG|VID|DSC)[_-]?\d+$/iu.test(s)))];
    const evo = store.evolution || { recentFocus: [], historicalFoundation: [] };
    const recentFocus = cleanTopics(evo.recentFocus);
    const historicalFoundation = cleanTopics(evo.historicalFoundation);
    const hasAny = Boolean(recentFocus.length || historicalFoundation.length || latestVisualHighlights.length || notesDigest.length);
    if (!hasAny) return null;
    return {
      ...(historicalFoundation.length ? { 历史业务积淀目录: historicalFoundation } : {}),
      ...(recentFocus.length ? { 近期最新活跃业务目录: recentFocus } : {}),
      ...(latestVisualHighlights.length ? { 最新上传实拍画面主题: latestVisualHighlights } : {}),
      ...(notesDigest.length ? { 最新上传笔记与文档摘要: notesDigest } : {})
    };
  }

  function recoverOrFindAsset(assetId) {
    const id = String(assetId || "").trim();
    if (!id) return null;
    const found = store.assets.find((a) => a.id === id);
    if (found) return found;
    if (!/^(?:chart|table_card|ai|lib)_[a-z0-9_]+$/i.test(id)) return null;

    let recovered = null;
    if (id.startsWith("chart_") || id.startsWith("table_card_")) {
      const kind = id.startsWith("table_card_") ? "table_card" : "chart";
      const svgFile = path.join(chartCacheDir, `${id}.svg`);
      const pngFile = path.join(chartCacheDir, `${id}.png`);
      const hasSvg = fs.existsSync(svgFile);
      const hasPng = fs.existsSync(pngFile) && fs.statSync(pngFile).size > 0;
      if (!hasSvg && !hasPng) return null;
      try {
        const st = fs.statSync(hasSvg ? svgFile : pngFile);
        const svgText = hasSvg ? fs.readFileSync(svgFile, "utf8") : "";
        const nowMs = st.mtimeMs || clock();
        recovered = {
          id,
          kind,
          label: kind === "chart" ? "数据对比图" : "方案对比表",
          tags: [kind === "chart" ? "专业图表" : "对比表格"],
          width: 820,
          height: 360,
          previewDataUrl: svgText ? svgToDataUrl(svgText) : "",
          svgFile: hasSvg ? svgFile : "",
          cacheFile: hasPng ? pngFile : "",
          mtimeMs: nowMs,
          createdAt: new Date(nowMs).toISOString()
        };
      } catch { return null; }
    } else if (id.startsWith("ai_") || id.startsWith("lib_")) {
      const isAi = id.startsWith("ai_");
      const dir = isAi ? aiCacheDir : libCacheDir;
      let cand = "";
      for (const ext of [".png", ".jpg", ".webp"]) {
        const p = path.join(dir, `${id}${ext}`);
        try {
          if (fs.existsSync(p) && fs.statSync(p).size > 0) { cand = p; break; }
        } catch {}
      }
      if (!cand) return null;
      try {
        const st = fs.statSync(cand);
        const thumb = makeThumbDataUrl(cand);
        const nowMs = st.mtimeMs || clock();
        recovered = {
          id,
          kind: isAi ? "ai" : (/_f\d+$/i.test(id) ? "video_frame" : "photo"),
          label: isAi ? "AI 场景补位图" : "现场实拍图",
          tags: [isAi ? "场景示意" : "实拍画面"],
          visionIndexed: isAi,
          category: isAi ? "site_operation" : "other",
          qualityScore: isAi ? 8 : 7,
          width: thumb.width || (isAi ? 1280 : 0),
          height: thumb.height || (isAi ? 720 : 0),
          previewDataUrl: thumb.dataUrl || "",
          cacheFile: cand,
          mtimeMs: nowMs,
          createdAt: new Date(nowMs).toISOString()
        };
      } catch { return null; }
    }
    if (!recovered) return null;
    mergeAndPruneAssets([recovered], new Set([...getProtectedIds(), id]));
    saveStore();
    return recovered;
  }

  function resolveAssetDataUrl(assetId) {
    const asset = recoverOrFindAsset(assetId);
    if (!asset) return "";
    const safeFile = resolveAssetFile(assetId);
    if (safeFile) {
      try {
        const bytes = fs.readFileSync(safeFile);
        const mime = detectImageMime(bytes) || "image/jpeg";
        if (bytes.length <= 15_000_000) return `data:${mime};base64,${bytes.toString("base64")}`;
      } catch {}
    }
    return SAFE_IMAGE_DATA_URL.test(String(asset.previewDataUrl || "")) ? asset.previewDataUrl : "";
  }

  function resolveAssetPreview(assetId) {
    const asset = recoverOrFindAsset(assetId);
    if (!asset) return null;
    const dataUrl = resolveAssetDataUrl(assetId);
    if (!dataUrl) return null;
    return {
      dataUrl,
      width: Number(asset.width) || 0,
      height: Number(asset.height) || 0
    };
  }

  function registerSvgAsset(kind, title, svg) {
    if (!svg) return null;
    const digest = sha(`${kind}|${svg}`).slice(0, 24);
    const id = `${kind}_${digest}`;
    const svgFile = path.join(chartCacheDir, `${id}.svg`);
    const pngFile = path.join(chartCacheDir, `${id}.png`);
    if (!fs.existsSync(svgFile)) fs.writeFileSync(svgFile, svg, "utf8");
    const previewDataUrl = svgToDataUrl(svg);
    let existing = store.assets.find((a) => a.id === id);
    if (!existing) {
      const nowMs = clock();
      existing = {
        id,
        kind,
        label: str(title, 48) || (kind === "chart" ? "数据对比图" : "方案对比表"),
        tags: [kind === "chart" ? "专业图表" : "对比表格"],
        width: 820,
        height: 360,
        previewDataUrl,
        svgFile,
        cacheFile: fs.existsSync(pngFile) ? pngFile : "",
        mtimeMs: nowMs,
        createdAt: new Date(nowMs).toISOString()
      };
      mergeAndPruneAssets([existing], getProtectedIds());
      saveStore();
    } else {
      existing.previewDataUrl = previewDataUrl;
      existing.svgFile = svgFile;
      if (!existing.mtimeMs) existing.mtimeMs = clock();
    }
    return existing;
  }

  async function ensureRasterized(assetId) {
    const asset = recoverOrFindAsset(assetId);
    if (!asset) return "";
    if (asset.cacheFile && fs.existsSync(asset.cacheFile)) return asset.cacheFile;
    if (!asset.svgFile || !fs.existsSync(asset.svgFile)) return "";
    const pngFile = path.join(chartCacheDir, `${asset.id}.png`);
    if (fs.existsSync(pngFile) && fs.statSync(pngFile).size > 0) {
      asset.cacheFile = pngFile;
      saveStore();
      return pngFile;
    }
    const svg = fs.readFileSync(asset.svgFile, "utf8");
    if (typeof rasterizeSvg === "function") {
      await rasterizeSvg(svg, pngFile);
    } else if (nativeImage && typeof nativeImage.createFromDataURL === "function") {
      const img = nativeImage.createFromDataURL(svgToDataUrl(svg));
      if (!img.isEmpty()) fs.writeFileSync(pngFile, img.toPNG());
    }
    if (fs.existsSync(pngFile) && fs.statSync(pngFile).size > 0) {
      asset.cacheFile = pngFile;
      saveStore();
      return pngFile;
    }
    return "";
  }

  function resolveAssetFile(assetId) {
    const asset = recoverOrFindAsset(assetId);
    if (!asset?.cacheFile) return "";
    const resolved = path.resolve(asset.cacheFile);
    const rootResolved = path.resolve(cacheRoot);
    if (!resolved.startsWith(rootResolved + path.sep)) return "";
    return fs.existsSync(resolved) ? resolved : "";
  }

  // Rhythm Layout Engine: binds 3-5 real retrieved photos + 2-3 consulting charts (total 5-8 visuals),
  // spacing them evenly across hero and sections[0..N-1] so visuals alternate cleanly without clumping.
  function autoBindArticleMedia(article, {
    usedAssetCounts = new Map(),
    intentGroup = "场景",
    lockedPhotos = null,
    excludedAssetIds = null,
    excludedClusterIds = null,
    avoidHeroAssetIds = null,
    strictSelectedOnly = false,
    allowEmptyLibrarySlots = false,
    preferAiHeroWhenNoLandscape = false,
    noLibraryTopUp = false
  } = {}) {
    const norm = normalizeStructuredArticle(article);
    const sectionCount = Math.max(1, norm.sections.length);
    const curSet = curatedSet();
    const activeIds = activeSourceIdSet();
    const lockedById = new Map((Array.isArray(lockedPhotos) ? lockedPhotos : []).map((p) => [p.refId, p]));
    const explicitLockedAssets = store.assets.filter((a) => lockedById.has(a.id) && isActiveLibraryAsset(a, activeIds) && a.cacheFile && fs.existsSync(a.cacheFile));
    for (const a of explicitLockedAssets) healPollutedDimensions(a);
    const libraryById = new Map([
      ...eligibleLibraryAssets(null).map((a) => [a.id, a]),
      ...eligibleCuratedAssets(null).map((a) => [a.id, a]),
      ...explicitLockedAssets.map((a) => [a.id, a])
    ]);

    const usedPhotoIds = new Set();
    const usedShotKeys = new Set();
    const photoSlots = [];
    const canUseHit = (hit) => {
      if (!hit || usedPhotoIds.has(hit.id)) return false;
      if (curSet.has(hit.id) || hit.userTopicUpload || Boolean(lockedById.get(hit.id)?.explicitPick)) return true;
      return !usedShotKeys.has(shotKeyOf(hit));
    };
    const cleanPhotoCaption = (rawCaption, hit) => {
      const stripped = String(rawCaption || "")
        .replace(/（未做视觉建档[^）]*）/gu, "")
        .replace(/\(未做视觉建档[^)]*\)/gu, "")
        .trim();
      return stripped || hit?.visionSummary || hit?.label || "现场实拍";
    };

    // 1. Honor AI's explicit selectedPhotos from pre-writing retrieval first (if not excluded).
    for (const sel of norm.selectedPhotos || []) {
      if (noLibraryTopUp && !lockedById.has(sel.refId)) continue;
      if (excludedAssetIds?.has(sel.refId) && !lockedById.has(sel.refId)) continue;
      const hit = libraryById.get(sel.refId);
      const sKey = hit ? shotKeyOf(hit) : "";
      if (canUseHit(hit)) {
        usedPhotoIds.add(hit.id);
        usedShotKeys.add(sKey);
        photoSlots.push({
          kind: "library",
          assetId: hit.id,
          caption: cleanPhotoCaption(sel.caption, hit),
          preferHero: sel.role === "hero"
        });
      }
    }

    // 2. Top up from batch-locked exclusive photos only when not strictly curated by Visual Director (or if 0 photos matched and no AI supplements will run).
    if (!strictSelectedOnly || (photoSlots.length === 0 && !allowEmptyLibrarySlots)) {
      for (const lp of lockedPhotos || []) {
        if (photoSlots.length >= 4) break;
        const hit = libraryById.get(lp.refId);
        const sKey = hit ? shotKeyOf(hit) : "";
        if (canUseHit(hit)) {
          usedPhotoIds.add(lp.refId);
          usedShotKeys.add(sKey);
          photoSlots.push({
            kind: "library",
            assetId: lp.refId,
            caption: cleanPhotoCaption(lp.summary, hit),
            preferHero: photoSlots.length === 0
          });
        }
      }

      if (!noLibraryTopUp && photoSlots.length < 4 && libraryById.size > photoSlots.length) {
        const mergedExcluded = new Set([...(excludedAssetIds || []), ...usedPhotoIds]);
        const retrieved = retrievePhotosForQuestion({
          questionText: `${norm.title} ${norm.summary || ""}`,
          intentGroup,
          limit: 4 - photoSlots.length,
          usedAssetCounts,
          excludedAssetIds: mergedExcluded,
          excludedClusterIds,
          excludedShotKeys: usedShotKeys
        });
        for (const r of retrieved) {
          if (photoSlots.length >= 4) break;
          const hit = libraryById.get(r.refId);
          const sKey = hit ? shotKeyOf(hit) : "";
          if (canUseHit(hit)) {
            usedPhotoIds.add(r.refId);
            usedShotKeys.add(sKey);
            const promptCaption = norm.imagePrompts[photoSlots.length]?.caption;
            photoSlots.push({
              kind: "library",
              assetId: r.refId,
              caption: cleanPhotoCaption(promptCaption || r.summary, hit),
              preferHero: photoSlots.length === 0
            });
          }
        }
      }
    } else if (!noLibraryTopUp && photoSlots.length < 3) {
      // Even under strictSelectedOnly, guarantee up to 3 real photos (for 3-image feed cover) strictly from
      // lockedPhotos or the user's Curated Pool — never pulling unrelated uncurated library assets.
      for (const lp of lockedPhotos || []) {
        if (photoSlots.length >= 3) break;
        const hit = libraryById.get(lp.refId);
        const sKey = hit ? shotKeyOf(hit) : "";
        if (canUseHit(hit)) {
          usedPhotoIds.add(lp.refId);
          usedShotKeys.add(sKey);
          photoSlots.push({
            kind: "library",
            assetId: lp.refId,
            caption: cleanPhotoCaption(lp.summary, hit),
            preferHero: photoSlots.length === 0
          });
        }
      }
      if (photoSlots.length < 3 && curSet.size > 0) {
        const curCandidates = eligibleCuratedAssets(usedPhotoIds)
          .filter((a) => canUseHit(a))
          .sort((a, b) => {
            const ua = Number(usedAssetCounts?.get?.(a.id)) || 0;
            const ub = Number(usedAssetCounts?.get?.(b.id)) || 0;
            if (ua !== ub) return ua - ub;
            const la = a.width >= a.height ? 1 : 0;
            const lb = b.width >= b.height ? 1 : 0;
            return lb - la;
          });
        for (const hit of curCandidates) {
          if (photoSlots.length >= 3) break;
          if (canUseHit(hit)) {
            usedPhotoIds.add(hit.id);
            usedShotKeys.add(shotKeyOf(hit));
            photoSlots.push({
              kind: "library",
              assetId: hit.id,
              caption: cleanPhotoCaption(hit.visionSummary || hit.label, hit),
              preferHero: photoSlots.length === 0
            });
          }
        }
      }
    }

    // 3. Visual structure: keep explicit charts (max 2); unconditionally synthesize 1 zero-fabrication flowchart when charts is empty and sections >= 2.
    const chartSpecs = norm.charts.length
      ? norm.charts.slice(0, 2)
      : (norm.sections.length >= 2 ? synthesizeFallbackCharts(norm.sections, norm.title).slice(0, 1) : []);
    const chartSlots = [];
    for (const spec of chartSpecs) {
      const svg = renderChartSvg(spec);
      const chartAsset = registerSvgAsset("chart", spec.title, svg);
      if (chartAsset) {
        chartSlots.push({
          kind: "chart",
          assetId: chartAsset.id,
          caption: spec.subtitle || spec.title,
          takeaway: spec.takeaway || ""
        });
      }
    }
    if (norm.table && chartSlots.length < 2) {
      const tableSvg = renderTableSvg(norm.table, `${norm.title.slice(0, 18)}对比`);
      const tableAsset = registerSvgAsset("table_card", norm.table.caption || "方案对比一览", tableSvg);
      if (tableAsset) {
        chartSlots.push({
          kind: "table_card",
          assetId: tableAsset.id,
          caption: norm.table.caption || "不同路径关键维度对比",
          takeaway: ""
        });
      }
    }

    // 4. Evenly interleave hero + inline visuals across sections (target 5-8 total slots),
    // rotating hero selection via MRU->LRU avoidHeroAssetIds so consecutive articles & sibling platforms don't repeat the same cover.
    const avoidHeroList = avoidHeroAssetIds instanceof Set
      ? [...avoidHeroAssetIds]
      : (Array.isArray(avoidHeroAssetIds) ? avoidHeroAssetIds.filter(Boolean) : []);
    const avoidHeroSet = new Set(avoidHeroList);
    const finalSlots = [];
    let heroPhotoIdx = -1;
    if (avoidHeroSet.size > 0 && photoSlots.length > 1) {
      heroPhotoIdx = photoSlots.findIndex((p) => !avoidHeroSet.has(p.assetId) && p.preferHero && isSharpEnough(libraryById.get(p.assetId), "hero"));
      if (heroPhotoIdx < 0) heroPhotoIdx = photoSlots.findIndex((p) => !avoidHeroSet.has(p.assetId) && isSharpEnough(libraryById.get(p.assetId), "hero"));
      if (heroPhotoIdx < 0 && !preferAiHeroWhenNoLandscape) heroPhotoIdx = photoSlots.findIndex((p) => !avoidHeroSet.has(p.assetId));
      if (heroPhotoIdx < 0) {
        // Every candidate was used recently: rotate to the least-recently-used one (largest index in MRU->LRU avoidHeroList).
        let bestIdx = -1, bestRank = -1;
        photoSlots.forEach((p, idx) => {
          if (preferAiHeroWhenNoLandscape && !isSharpEnough(libraryById.get(p.assetId), "hero")) return;
          const pos = avoidHeroList.indexOf(p.assetId);
          const rank = pos < 0 ? Number.MAX_SAFE_INTEGER : pos;
          if (rank > bestRank) { bestRank = rank; bestIdx = idx; }
        });
        heroPhotoIdx = bestIdx;
      }
    }
    if (heroPhotoIdx < 0) heroPhotoIdx = photoSlots.findIndex((p) => p.preferHero && isSharpEnough(libraryById.get(p.assetId), "hero"));
    if (heroPhotoIdx < 0) heroPhotoIdx = photoSlots.findIndex((p) => isSharpEnough(libraryById.get(p.assetId), "hero"));
    if (heroPhotoIdx < 0 && !preferAiHeroWhenNoLandscape) heroPhotoIdx = photoSlots.findIndex((p) => p.preferHero);
    const heroSource = heroPhotoIdx >= 0 ? photoSlots.splice(heroPhotoIdx, 1)[0] : (!preferAiHeroWhenNoLandscape ? photoSlots.shift() : null);
    if (heroSource) {
      finalSlots.push({
        slotId: "slot_hero",
        role: "hero",
        afterSection: 0,
        kind: heroSource.kind,
        assetId: heroSource.assetId,
        caption: heroSource.caption,
        takeaway: ""
      });
    }

    // Interleave remaining charts and photos evenly across sections 0..sectionCount-1.
    const interleaved = [];
    const maxPairs = Math.max(chartSlots.length, photoSlots.length);
    for (let i = 0; i < maxPairs; i++) {
      if (i < chartSlots.length) interleaved.push(chartSlots[i]);
      if (i < photoSlots.length) interleaved.push(photoSlots[i]);
    }

    interleaved.slice(0, MAX_MEDIA_SLOTS - finalSlots.length).forEach((item, idx) => {
      const secIndex = Math.min(sectionCount - 1, Math.floor((idx * sectionCount) / Math.max(1, interleaved.length)));
      finalSlots.push({
        slotId: `slot_${item.kind}_${idx + 1}`,
        role: (!finalSlots.length && idx === 0 && !preferAiHeroWhenNoLandscape) ? "hero" : "inline",
        afterSection: secIndex,
        kind: item.kind,
        assetId: item.assetId,
        caption: item.caption,
        takeaway: item.takeaway || ""
      });
    });

    return finalSlots.slice(0, MAX_MEDIA_SLOTS);
  }

  async function verifyGeneratedAiAsset(dataUrl, { expectedTopic = "", role = "inline" } = {}) {
    if (!gatewayClient || typeof gatewayClient.fetch !== "function" || !dataUrl || !SAFE_IMAGE_DATA_URL.test(dataUrl)) {
      return { usable: true, qualityScore: 7, note: "skipped_no_gateway" };
    }
    const caps = gatewayClient.status()?.capabilities || {};
    if (caps.volcengine_ark !== true) return { usable: true, qualityScore: 7, note: "skipped_no_vlm" };
    try {
      const prompt = `请作为商业图文美术总监质检这张 AI 生成${role === "hero" ? "文章首图封面" : "正文配图"}（目标主题：${str(expectedTopic, 80) || "真实商业产品与作业场景"}）。严格检查：1.有无乱码/多余文字/水印；2.是否严重跑题错位（如把清洁无人机画成农田打药机、现代写字楼窗外画古镇小桥）；3.有无明显机械/人体畸形（悬空滚刷、假手指、室内干展厅戴安全帽）；4.是否像廉价图库假摆拍（白领举平板假笑看镜头）。只返回紧凑 JSON：{"usable":true,"qualityScore":8,"reason":""}`;
      const res = await withBillingFeature("geo", () => gatewayClient.fetch(gatewayClient.url("/volcengine/ark/chat/completions"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        timeoutMs: 30_000,
        body: JSON.stringify({
          model: VISION_MODEL,
          thinking: { type: "disabled" },
          max_tokens: 240,
          messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }, { type: "text", text: prompt }] }]
        })
      }));
      if (!res.ok) return { usable: true, qualityScore: 7, note: "vlm_unavailable" };
      const payload = await res.json().catch(() => null);
      const parsed = parseModelJsonObject(payload?.choices?.[0]?.message?.content);
      if (!parsed || typeof parsed !== "object") return { usable: true, qualityScore: 7, note: "vlm_unparsed" };
      const q = Math.max(1, Math.min(10, Math.round(Number(parsed.qualityScore) || 6)));
      return {
        usable: parsed.usable !== false && q >= (role === "hero" ? 7 : 6),
        qualityScore: q,
        note: withoutPromptTokens(str(parsed.reason, 80))
      };
    } catch {
      return { usable: true, qualityScore: 7, note: "vlm_timeout" };
    }
  }

  const AI_DOCUMENTARY_GUARD_SUFFIX = ". Natural candid documentary photography, realistic modern Chinese commercial building interior or authentic commercial workspace, subtle practical lighting, shot on 35mm mirrorless camera. Strictly avoid: smiling stock models, white-collar group posing with tablets, agricultural farmland crop-spraying drone, ancient Chinese garden bridge, neon sci-fi hologram, indoor hardhats in dry showroom, floating mechanical parts, any text, letters, numbers, logos, or watermarks.";

  async function generateSceneSupplement({ sceneHint, existingTaskId = "", role = "inline", expectedTopic = "", onPersistJob = () => {}, _retried = false }) {
    if (!gatewayClient || typeof gatewayClient.fetch !== "function" || !gatewayClient.isEnabled?.()) {
      throw fail("GEO_AI_IMAGE_UNAVAILABLE", "云端生图服务当前未启用，可直接使用素材库实拍图与数据图表发布。");
    }
    await gatewayClient.initialize();
    const caps = gatewayClient.status()?.capabilities || {};
    if (caps.apimart !== true) {
      throw fail("GEO_AI_IMAGE_UNAVAILABLE", "当前网关未开启生图能力，可直接使用素材库照片与数据图表发布。");
    }

    let taskId = str(existingTaskId, 120);
    if (!taskId) {
      const baseHint = withoutPromptTokens(str(sceneHint, 380)) || "Modern commercial building lobby and clean epoxy floor wide shot in natural daylight";
      const guardedHint = /Strictly avoid:/i.test(baseHint) ? baseHint : `${baseHint}${AI_DOCUMENTARY_GUARD_SUFFIX}`;
      const submitPrompt = (ver) => withBillingFeature("geo", () => gatewayClient.fetch(gatewayClient.url("/apimart/images/generations"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        timeoutMs: 45_000,
        body: JSON.stringify({ model: "gpt-image-2", resolution: "1k", n: 1, size: "16:9", prompt: `${promptRef("geo.scene_image.prefix", ver)}${guardedHint}` })
      }));
      onPersistJob({ status: "submitting", taskId: "" });
      let submitRes;
      try {
        submitRes = await submitPrompt(3);
        for (const fallbackVer of [2, 1]) {
          if (submitRes.ok || (submitRes.status !== 400 && submitRes.status !== 422)) break;
          const errText = await submitRes.clone?.().text?.().catch(() => "") || await submitRes.text().catch(() => "");
          if (!/prompt/i.test(errText)) break;
          submitRes = await submitPrompt(fallbackVer);
        }
      } catch {
        onPersistJob({ status: "outcome_unknown", taskId: "" });
        throw fail("GEO_AI_IMAGE_UNKNOWN", "生图请求结果未确认，为避免重复扣费已暂停自动重试；请稍后核对或手动确认重发。");
      }
      if (!submitRes.ok) {
        if (submitRes.status >= 400 && submitRes.status < 500 && submitRes.status !== 408) {
          onPersistJob({ status: "not_sent", taskId: "" });
          throw fail("GEO_AI_IMAGE_REJECTED", "云端拒绝了这次补景生图请求（未扣费），可以换一句画面描述再试。");
        }
        onPersistJob({ status: "outcome_unknown", taskId: "" });
        throw fail("GEO_AI_IMAGE_UNKNOWN", "云端生图状态暂不明确，未重复提交；请稍后再试。");
      }
      const submitBody = await submitRes.json().catch(() => ({}));
      const node = submitBody?.data || submitBody;
      taskId = str(Array.isArray(node) ? node[0]?.task_id : (node?.task_id || submitBody?.task_id), 120);
      if (!taskId) {
        onPersistJob({ status: "outcome_unknown", taskId: "" });
        throw fail("GEO_AI_IMAGE_UNKNOWN", "未收到生图任务编号，已停止自动重提以免重复扣费。");
      }
      onPersistJob({ status: "polling", taskId });
    }

    for (let attempt = 0; attempt < 36; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 2500));
      let pollRes;
      try {
        pollRes = await gatewayClient.fetch(gatewayClient.url(`/apimart/tasks/${encodeURIComponent(taskId)}?language=en`), {
          method: "GET",
          headers: { Accept: "application/json" },
          timeoutMs: 25_000
        });
      } catch {
        if (attempt >= 4) break;
        continue;
      }
      if (!pollRes.ok) continue;
      const pollBody = await pollRes.json().catch(() => ({}));
      const d = pollBody?.data || pollBody;
      const st = String(d?.status || "").toLowerCase();
      if (st === "completed") {
        try {
          const imgs = d?.result?.images || d?.images || [];
          const imgUrl = Array.isArray(imgs[0]?.url) ? imgs[0].url[0] : (imgs[0]?.url || d?.result?.url);
          if (!imgUrl) throw fail("GEO_AI_IMAGE_EMPTY", "生图已完成但未返回图片地址。");
          const { buffer, mime } = await downloadImage(imgUrl);
          const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
          const id = `ai_${sha(taskId).slice(0, 20)}`;
          const dest = path.join(aiCacheDir, `${id}.${ext}`);
          fs.writeFileSync(dest, buffer);
          const thumb = await makeThumbAsync(dest);
          const qa = await verifyGeneratedAiAsset(thumb.dataUrl, { expectedTopic: expectedTopic || sceneHint, role });
          if (!qa.usable && role === "hero" && !_retried && !existingTaskId) {
            try { fs.unlinkSync(dest); } catch {}
            return generateSceneSupplement({
              sceneHint: "Wide architectural photograph of a modern spotless Chinese commercial office lobby or clean logistics corridor in natural daylight, calm realistic space, no people, no close-up logos, no text",
              role: "hero",
              expectedTopic,
              onPersistJob,
              _retried: true
            });
          }
          const nowMs = clock();
          const asset = {
            id,
            kind: "ai",
            label: role === "hero" ? "AI 定制封面" : "AI 场景补位图",
            tags: [role === "hero" ? "封面图" : "场景示意"],
            visionIndexed: true,
            category: "site_operation",
            usableForArticle: qa.usable,
            visionSummary: qa.usable ? (role === "hero" ? "16:9 纪实风格封面图" : "终端应用实景示意") : `质检未通过：${qa.reason || "画质不达标"}`,
            visibleText: "",
            qualityScore: qa.qualityScore,
            width: thumb.width || 1280,
            height: thumb.height || 720,
            previewDataUrl: thumb.dataUrl,
            cacheFile: dest,
            mtimeMs: nowMs,
            createdAt: new Date(nowMs).toISOString()
          };
          mergeAndPruneAssets([asset], getProtectedIds());
          saveStore();
          if (!qa.usable) {
            onPersistJob({ status: "failed", taskId });
            throw fail("GEO_AI_IMAGE_QA_REJECTED", `生成的配图未通过质量检查（${qa.reason || "画面失真"}），已自动放弃以免影响观感。`);
          }
          onPersistJob({ status: "completed", taskId, assetId: id });
          return asset;
        } catch (downloadErr) {
          if (downloadErr?.code === "GEO_AI_IMAGE_QA_REJECTED") throw downloadErr;
          onPersistJob({ status: "outcome_unknown", taskId });
          throw downloadErr;
        }
      }
      if (["failed", "error", "cancelled"].includes(st)) {
        onPersistJob({ status: "failed", taskId });
        throw fail("GEO_AI_IMAGE_FAILED", "这次场景配图没有生成成功，可以再试一次。");
      }
    }
    onPersistJob({ status: "outcome_unknown", taskId });
    throw fail("GEO_AI_IMAGE_PENDING", "场景图仍在云端生成中，稍后点「取回补图结果」即可获取，不会重复扣费。");
  }

  // Zero disk or UNC path leakage to renderer.
  function publicSnapshot() {
    const activeIds = activeSourceIdSet();
    const libAssets = store.assets.filter((a) => isActiveLibraryAsset(a, activeIds));
    const visionIndexedCount = libAssets.filter((a) => a.visionIndexed).length;
    const sharpEnoughCount = libAssets.filter((a) => a.usableForArticle !== false && !a.lowRes && isSharpEnough(a, "inline")).length;
    const newestMtimeMs = libAssets.reduce((mx, a) => Math.max(mx, Number(a.mtimeMs) || 0), 0);
    const primarySource = store.sources[0] || null;
    const curatedIds = getCuratedAssetIds();
    const curatedIdSet = new Set(curatedIds);
    const protectedIds = new Set([...(typeof getProtectedIds === "function" ? getProtectedIds() : new Set()), ...curatedIds]);
    const protectedAssets = store.assets.filter((a) => protectedIds.has(a.id));
    const protectedSet = new Set(protectedAssets.map((a) => a.id));
    const restAssets = store.assets
      .filter((a) => !protectedSet.has(a.id))
      .sort((a, b) => {
        const aUsable = a.usableForArticle !== false && !a.lowRes ? 1 : 0;
        const bUsable = b.usableForArticle !== false && !b.lowRes ? 1 : 0;
        if (bUsable !== aUsable) return bUsable - aUsable;
        return (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0);
      });
    const snapshotAssets = [...protectedAssets, ...restAssets].slice(0, MAX_SNAPSHOT_ASSETS);

    return {
      folderConfigured: store.sources.length > 0,
      folderLabel: store.sources.length > 1 ? `${primarySource.label} 等 ${store.sources.length} 个来源` : (primarySource?.label || ""),
      scannedAt: primarySource?.scannedAt || "",
      visionIndexedCount,
      visionTotalCount: libAssets.length,
      curatedIds,
      curatedCount: curatedIds.length,
      libraryStats: {
        totalPhotosAndFrames: libAssets.length,
        sharpEnoughCount,
        newestMtimeMs
      },
      notesCount: (store.notes || []).length,
      recentFocus: (store.evolution?.recentFocus || []).slice(0, 6),
      historicalFoundation: (store.evolution?.historicalFoundation || []).slice(0, 5),
      aiAvailable: Boolean(gatewayClient?.isEnabled?.()),
      sources: store.sources.map((s) => ({
        id: s.id,
        kind: s.kind,
        label: s.label,
        isNetwork: Boolean(s.isNetwork),
        online: s.online !== false,
        count: Number(s.count) || 0,
        dirsVisited: Number(s.dirsVisited) || 0,
        filesSeen: Number(s.filesSeen) || 0,
        imagesSeen: Number(s.imagesSeen) || 0,
        videosSeen: Number(s.videosSeen) || 0,
        cached: Number(s.cached) || Number(s.count) || 0,
        truncated: Boolean(s.truncated),
        truncatedReason: s.truncatedReason || "",
        scannedAt: s.scannedAt || ""
      })),
      assets: snapshotAssets.map((a) => ({
        id: a.id,
        kind: a.kind,
        label: a.label,
        category: a.category || "other",
        categoryLabel: CATEGORY_LABELS[a.category] || (a.kind === "chart" ? "专业图表" : a.kind === "table_card" ? "对比矩阵" : a.kind === "ai" ? "AI 补景" : "实拍画面"),
        visionIndexed: Boolean(a.visionIndexed),
        visionSummary: a.visionSummary || "",
        qualityScore: a.qualityScore || 7,
        tags: a.tags || [],
        width: a.width || 0,
        height: a.height || 0,
        rotation: Number(a.rotation) || 0,
        userTopicUpload: Boolean(a.userTopicUpload),
        usableForArticle: a.usableForArticle !== false,
        humanDemeanor: a.audit?.humanDemeanor || "",
        curated: curatedIdSet.has(a.id),
        detached: (a.kind === "photo" || a.kind === "video_frame") && !isActiveLibraryAsset(a, activeIds),
        previewDataUrl: a.previewDataUrl || "",
        createdAt: a.createdAt || ""
      }))
    };
  }

  function listMediaAssets({ query = "", folder = "", kind = "all", curatedOnly = false, offset = 0, limit = 48 } = {}) {
    const q = String(query || "").trim().toLowerCase();
    const f = String(folder || "").trim();
    const k = kind === "photo" ? "photo" : "all";
    const onlyCurated = curatedOnly === true;
    const curSet = curatedSet();
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const safeLimit = Math.max(1, Math.min(96, Math.floor(Number(limit) || 48)));
    const sourceNames = new Set(store.sources.map((s) => s.label.replace(/^网盘\s*·\s*/u, "")));
    const subFolderOf = (a) => {
      const tags = Array.isArray(a.tags) ? a.tags : [];
      const pick = tags.find((t) => t && !sourceNames.has(t) && !/\.(?:jpe?g|png|webp|mp4|mov|m4v)$/iu.test(t));
      return pick || tags[1] || tags[0] || "默认";
    };
    const activeIds = activeSourceIdSet();
    const all = store.assets.filter((a) => (
      isActiveLibraryAsset(a, activeIds)
      && !IRRELEVANT_MEDIA_NAME.test(`${a.label || ""} ${(a.tags || []).join(" ")}`)
    ));
    const photoTotal = all.filter((a) => a.kind === "photo").length;
    const curatedCount = all.filter((a) => curSet.has(a.id)).length;
    const folderCounts = new Map();
    for (const a of all) {
      const sf = subFolderOf(a);
      folderCounts.set(sf, (folderCounts.get(sf) || 0) + 1);
    }
    const folders = [...folderCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([name, count]) => ({ name, count }));
    const filtered = all.filter((a) => {
      if (k === "photo" && a.kind !== "photo") return false;
      if (onlyCurated && !curSet.has(a.id)) return false;
      if (f && subFolderOf(a) !== f && !(a.tags || []).includes(f)) return false;
      if (q) {
        const hay = `${a.label || ""} ${a.visionSummary || ""} ${a.visibleText || ""} ${(a.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => {
      const aUsable = a.usableForArticle !== false && !a.lowRes ? 1 : 0;
      const bUsable = b.usableForArticle !== false && !b.lowRes ? 1 : 0;
      if (bUsable !== aUsable) return bUsable - aUsable;
      const aLive = /第一天|第二天|第三天|第[123]天|森妮拍摄|实操|探厂|试机/u.test((a.tags || []).join(" ")) ? 1 : (/矩阵图/u.test((a.tags || []).join(" ")) ? -1 : 0);
      const bLive = /第一天|第二天|第三天|第[123]天|森妮拍摄|实操|探厂|试机/u.test((b.tags || []).join(" ")) ? 1 : (/矩阵图/u.test((b.tags || []).join(" ")) ? -1 : 0);
      if (bLive !== aLive) return bLive - aLive;
      return (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0);
    });
    const items = filtered.slice(safeOffset, safeOffset + safeLimit).map((a) => ({
      id: a.id,
      kind: a.kind,
      label: a.label || "",
      visionSummary: a.visionSummary || "",
      subFolder: subFolderOf(a),
      width: Number(a.width) || 0,
      height: Number(a.height) || 0,
      rotation: Number(a.rotation) || 0,
      userTopicUpload: Boolean(a.userTopicUpload),
      usableForArticle: a.usableForArticle !== false,
      humanDemeanor: a.audit?.humanDemeanor || "",
      curated: curSet.has(a.id),
      previewDataUrl: a.previewDataUrl || ""
    }));
    return { total: filtered.length, photoTotal, curatedCount, offset: safeOffset, limit: safeLimit, folders, items };
  }

  function currentFolderPath() {
    return store.sources.find((s) => s.kind === "folder")?.path || "";
  }

  function setProtectedIdsProvider(fn) {
    if (typeof fn === "function") {
      getProtectedIds = fn;
      pruneDetachedUnprotectedAssets(fn());
    }
  }

  return {
    setProtectedIdsProvider,
    isActiveAsset,
    scanFolder,
    importFiles,
    syncContentEngineLibrary,
    quickSyncRecentFolders,
    refreshAllSources,
    repairAssetDimensions,
    removeSource,
    indexUnanalyzedAssets,
    retrievePhotosForQuestion,
    allocateBatchMediaPools,
    getEvolutionDigest,
    resolveAssetDataUrl,
    resolveAssetPreview,
    currentFolderPath,
    registerSvgAsset,
    ensureRasterized,
    resolveAssetFile,
    recoverAsset: recoverOrFindAsset,
    autoBindArticleMedia,
    generateSceneSupplement,
    rotateAsset,
    removeAsset,
    getCuratedAssetIds,
    toggleCuratedAsset,
    setCuratedAssets,
    listMediaAssets,
    shotKeyOf,
    isSharpEnough,
    publicSnapshot
  };
}

module.exports = {
  SENSITIVE_NAME,
  MAX_MEDIA_SLOTS,
  CATEGORY_LABELS,
  PLATFORM_TITLE_SAFE_LIMITS,
  DEFAULT_TITLE_SAFE_LIMIT,
  clampTitleToPlatformLimit,
  intentFrameworkForGroup,
  escapeXml,
  formatInlineHtml,
  stripInlineMarks,
  wrapTextLines,
  normalizeOneChart,
  normalizeCharts,
  applyEditorialCriticPass,
  cleanDirectorNotesFromParagraphs,
  synthesizeFallbackCharts,
  normalizeStructuredArticle,
  composeBodyText,
  renderBarCompareSvg,
  renderProcessFlowSvg,
  renderArchitectureBentoSvg,
  renderDecisionTreeSvg,
  renderChartSvg,
  renderTableSvg,
  svgToDataUrl,
  parseModelJsonObject,
  extractSafeNoteText,
  isValidBusinessNoteText,
  readJpegExifCaptureDate,
  parseDateFromPathOrName,
  extractMediaCaptureMeta,
  stripStaleArchiveDates,
  computeArticleTimeAnchor,
  scrubStaleMonthsInText,
  hasHeavySubtitleOverlay,
  subjectMismatchPenalty,
  planArticleVisualLayout,
  buildWechatInlineHtml,
  buildPublishPayload,
  fetchPublicWinnerPage,
  inspectWinnerPageHtml,
  createGeoMediaService
};
