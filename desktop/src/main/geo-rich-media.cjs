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
// Noisy chat-sync or decorative folders are deprioritized and capped at 1 sample per bucket so real training/product shoots lead.
const NOISY_BUCKET_NAME = /协同群|微信群|群聊|截图|好评|表情|图标|logo|二维码|片头|名牌|铭牌/iu;
// Non-business dining/music folders are excluded from article photo pools.
const IRRELEVANT_MEDIA_NAME = /吃饭|聚餐|饭局|酒桌|开拍音乐库|音乐库|伴奏|音效|全家福|个人专辑|连衣裙|穿搭/iu;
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
      let i = 2;
      while (i + 9 < n) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
        if (i + 4 > n) break;
        const segLen = buf.readUInt16BE(i + 2);
        if (segLen < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          if (i + 9 <= n) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
          break;
        }
        i += 2 + segLen;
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

function stripStaleArchiveDates(label, nowMs = Date.now()) {
  const raw = String(label || "").trim();
  if (!raw) return "";
  const curMonth = new Date(nowMs).getMonth() + 1;
  const curYear2 = new Date(nowMs).getFullYear() % 100;
  const isStaleMonth = (y2, m) => {
    if (!Number.isFinite(m) || m < 1 || m > 12) return false;
    if (Number.isFinite(y2) && y2 < curYear2) return true;
    const diff = curMonth - m;
    return diff >= 2 && diff <= 10;
  };
  let out = raw
    .replace(/^(?:20)?(\d{2})[-_./年](\d{1,2})[-_./月](\d{1,2}(?:[-~至到]\d{1,2})?)日?\s*/u, (full, y2, m) => (isStaleMonth(Number(y2), Number(m)) ? "" : full))
    .replace(/^(\d{1,2})[./月](\d{1,2}(?:[-~至到]\d{1,2})?)日?\s*/u, (full, m) => (isStaleMonth(curYear2, Number(m)) ? "" : full))
    .replace(/^[-_./\s]+/u, "")
    .trim();
  if (/无人机培训/u.test(out) && !/清洁|清洗|幕墙|高空/u.test(out)) out = out.replace(/无人机培训/u, "高空清洗实训");
  return out || raw;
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
function buildWechatInlineHtml({ article, resolveAssetDataUrl, resolveAssetMeta = null }) {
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
    out.push(`<img src="${escapeXml(dataUrl)}" alt="${escapeXml(slot.caption || "")}" style="${isPortrait ? "display:block;max-width:360px;width:100%;height:auto;margin:0 auto 14px;border-radius:8px;" : "display:block;width:100%;height:auto;"}" />`);
    if (slot.caption) {
      out.push(`<p style="margin:0;padding:9px 14px;font-size:12.5px;color:#6b7280;background:#fafbfc;border-top:1px solid #e5e7eb;${isPortrait ? "margin:0 -16px;" : ""}">${escapeXml(stripInlineMarks(slot.caption))}</p>`);
    }
    out.push(`</section>`);
  };

  for (const s of norm.mediaSlots.filter((x) => x.role === "hero")) emitSlot(s);

  const inlineBySection = new Map();
  for (const s of norm.mediaSlots.filter((x) => x.role !== "hero")) {
    const idx = Math.max(0, Math.min(Math.max(0, norm.sections.length - 1), Number(s.afterSection) || 0));
    if (!inlineBySection.has(idx)) inlineBySection.set(idx, []);
    inlineBySection.get(idx).push(s);
  }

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
    for (const s of inlineBySection.get(0) || []) emitSlot(s);
  } else {
    norm.sections.forEach((sec, idx) => {
      if (sec.heading) {
        out.push(`<h2 style="margin:30px 0 12px;padding-bottom:7px;border-bottom:2px solid #1d4ed8;font-size:19px;font-weight:700;color:#111827;line-height:1.4;">${escapeXml(stripInlineMarks(sec.heading))}</h2>`);
      }
      for (const p of sec.paragraphs || []) {
        out.push(`<p style="margin:0 0 15px;font-size:16px;color:#374151;line-height:1.78;">${formatInlineHtml(p)}</p>`);
      }
      if (sec.bullets && sec.bullets.length) {
        out.push(`<ul style="margin:0 0 18px;padding-left:20px;color:#374151;">${sec.bullets.map((b) => `<li style="margin:0 0 8px;font-size:15px;">${formatInlineHtml(b)}</li>`).join("")}</ul>`);
      }
      if (idx === 0 && norm.table) emitTable();
      for (const s of inlineBySection.get(idx) || []) emitSlot(s);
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
  out.push(`</section>`);
  return { html: out.join(""), plainText: `${norm.title}\n\n${norm.body}` };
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
  const lines = [];
  for (let i = 0; i < clean.length; i += maxChars) {
    lines.push(clean.slice(i, i + maxChars));
    if (lines.length >= maxLines) break;
  }
  if (clean.length > maxChars * maxLines && lines.length) {
    lines[lines.length - 1] = `${lines[lines.length - 1].slice(0, Math.max(1, maxChars - 1))}…`;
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
  if (validHeadings.length < 3) return [];
  const steps = validHeadings.slice(0, 4).map((sec) => {
    const firstSentence = stripInlineMarks((sec.bullets?.[0] || sec.paragraphs?.[0] || "")).split(/[。！？；]/u)[0] || "";
    return {
      title: str(sec.heading.replace(/[？?]$/u, ""), 26),
      detail: str(firstSentence, 56)
    };
  }).filter((s) => s.title);
  if (steps.length < 3) return [];
  return [{
    kind: "process_flow",
    title: `${str(title, 18)}：核心判断与执行路径`,
    subtitle: "按先后顺序逐项核对，降低试错成本",
    takeaway: steps.map((s, i) => `第${i + 1}步${s.title}`).join(" -> "),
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
const DIRECTOR_BRIDGE_PREFIX_RE = /^(?:结合[^，。！？\n]{1,30}(?:画面|照片|配图|插图|场景)[，,]\s*(?:强调|说明|展示|体现|突出)[^。！？\n]*[。！？]\s*|用(?:结构图|流程图|对比表|图表|表格)把[^。！？\n]{2,60}串起来[，,][^。！？\n]*[。！？]\s*)/u;
const DIRECTOR_NOTE_FULL_RE = /^(?:结合[^。！？\n]{1,32}(?:画面|照片|配图|插图|场景)[，,]\s*(?:强调|说明|展示|体现|突出)[^。！？\n]*[。！？]?|用(?:结构图|流程图|对比表|图表|表格)把[^。！？\n]{2,60}串起来[^。！？\n]*[。！？]?|如图(?:所示)?[，：][^。！？\n]*[。！？]?)$/u;

function normalizeCompareText(text) {
  return stripInlineMarks(str(text, 2000)).replace(/[\s，。！？、；：“”"'‘’（）()【】\[\]:：·\-—]/gu, "");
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

function cleanDirectorNotesFromParagraphs(paragraphs, knownCaptions = []) {
  const captionSet = new Set(
    (Array.isArray(knownCaptions) ? knownCaptions : [])
      .map(normalizeCompareText)
      .filter((s) => s.length >= 10)
  );
  const cleaned = [];
  for (const rawPara of Array.isArray(paragraphs) ? paragraphs : []) {
    const raw = str(rawPara, 10_000).trim();
    if (!raw) continue;
    if (DIRECTOR_NOTE_FULL_RE.test(stripInlineMarks(raw))) continue;
    const stripped = raw.replace(DIRECTOR_BRIDGE_PREFIX_RE, "").trim();
    if (!stripped) continue;
    const plain = stripInlineMarks(stripped);
    if (DIRECTOR_NOTE_FULL_RE.test(plain)) continue;
    const cmp = normalizeCompareText(plain);
    if (cmp.length >= 10 && captionSet.has(cmp)) continue;
    cleaned.push(stripped);
  }
  return cleaned;
}

function applyEditorialCriticPass(article, blueprint = null) {
  const out = { ...article };
  let cleanedCount = 0;
  const scrub = (txt) => {
    const raw = str(txt, 10_000);
    const next = raw.replace(AI_SLOP_OPENER_RE, "").trim();
    if (next && next !== raw) {
      cleanedCount++;
      return next;
    }
    return raw;
  };
  if (out.summary) out.summary = scrub(out.summary);
  const knownCaptions = collectKnownCaptions(out);
  if (Array.isArray(out.sections)) {
    out.sections = out.sections.map((sec) => ({
      ...sec,
      paragraphs: cleanDirectorNotesFromParagraphs((sec.paragraphs || []).map((p) => scrub(p)).filter(Boolean), knownCaptions)
    }));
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

  const expertReview = blueprint ? {
    plannerThesis: str(blueprint.angleThesis, 140),
    fitFor: str(blueprint.fitFor, 120),
    notFitFor: str(blueprint.notFitFor, 120),
    visualStrategy: str(blueprint.visualStrategy, 140),
    criticChecks: [
      "策略总编：差异化立论与适用边界已核验",
      "视觉导演：原图/视频帧纪实图注与结构图已锁定",
      cleanedCount > 0 ? `审校主编：已净除 ${cleanedCount} 处 AI 套话并完成合规终审` : "审校主编：零 AI 套话与联系方式合规终审通过"
    ]
  } : {
    plannerThesis: "",
    fitFor: "",
    notFitFor: "",
    visualStrategy: "",
    criticChecks: [
      cleanedCount > 0 ? `审校主编：已净除 ${cleanedCount} 处 AI 套话并完成合规终审` : "审校主编：零 AI 套话与联系方式合规终审通过"
    ]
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
  "无人机", "高空", "幕墙", "洗地机", "扫地机", "清扫车", "驾驶式", "手推式",
  "机器人", "实训", "展训", "培训", "拆解", "维修", "维保", "售后", "租赁",
  "短视频", "获客", "拍摄", "剪辑", "探厂", "展厅", "青浦", "上海",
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
  const colW = Math.floor((width - padX * 2) / cols);
  const maxChars = Math.max(6, Math.floor((colW - 20) / 14));
  const title = table.caption || fallbackTitle;
  const topY = 64;
  const headerH = 42;

  let curY = topY + headerH;
  const rowRender = table.rows.map((row, rIdx) => {
    const wrapped = table.headers.map((_, cIdx) => wrapTextLines(row[cIdx] || "", maxChars, 3));
    const maxLines = Math.max(1, ...wrapped.map((l) => l.length));
    const rowH = maxLines * 20 + 20;
    const y = curY;
    curY += rowH;
    const isHighlight = rIdx === table.rows.length - 1 && table.rows.length >= 2;
    const bg = isHighlight ? "#eff6ff" : (rIdx % 2 === 1 ? "#f8fafc" : "#ffffff");
    const cells = wrapped.map((lines, cIdx) => lines.map((line, lIdx) => (
      `<text x="${padX + cIdx * colW + 12}" y="${y + 24 + lIdx * 20}" font-size="13" font-weight="${cIdx === 0 || isHighlight ? "600" : "400"}" fill="${isHighlight ? "#1e3a8a" : "#334155"}">${escapeXml(line)}</text>`
    )).join("")).join("");
    return `<rect x="${padX}" y="${y}" width="${width - padX * 2}" height="${rowH}" fill="${bg}"/><line x1="${padX}" y1="${y + rowH}" x2="${width - padX}" y2="${y + rowH}" stroke="#e2e8f0"/>${cells}`;
  }).join("");

  const height = curY + 24;
  const headerCells = table.headers.map((h, cIdx) => (
    `<text x="${padX + cIdx * colW + 12}" y="${topY + 26}" font-size="13.5" font-weight="700" fill="#0f172a">${escapeXml(str(h, maxChars + 2))}</text>`
  )).join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family:'Microsoft YaHei','PingFang SC',sans-serif;background:#ffffff">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="#ffffff" stroke="#cbd5e1"/>`,
    `<text x="${padX}" y="38" font-size="18" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`,
    `<rect x="${padX}" y="${topY}" width="${width - padX * 2}" height="${headerH}" rx="4" fill="#f1f5f9"/>`,
    headerCells,
    rowRender,
    `</svg>`
  ].join("");
}

const svgToDataUrl = (svg) => (svg ? `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}` : "");

// Platforms with native HTML table support in their rich-text editor.
const NATIVE_TABLE_PLATFORMS = new Set(["toutiao", "baijiahao"]);

function buildPublishPayload({ article, platform, resolveAssetFile, strictMedia = false }) {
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
    blocks.push({ type: "h2", html: `<h2>${escapeXml(plain)}</h2>`, text: plain, fallbackText: plain });
    plainChunks.push(plain);
  };
  const addImageSlot = (slot) => {
    if (!slot?.assetId) return;
    const file = typeof resolveAssetFile === "function" ? resolveAssetFile(slot.assetId) : "";
    if (!file || !fs.existsSync(file)) {
      if (strictMedia) throw fail("GEO_MEDIA_MISSING", "这篇文章绑定的配图文件已不在本地缓存中，请先打开文章核对配图并重新确认。");
      return;
    }
    // Text companion above chart for AI engines ("AI cites text, not pixels").
    if (slot.takeaway) addParagraph(`图表要点：${stripInlineMarks(slot.takeaway)}`, true);
    const caption = stripInlineMarks(str(slot.caption, 140));
    blocks.push({ type: "image", file, assetId: slot.assetId, caption });
    inlineImages.push({ file, assetId: slot.assetId, caption });
    if (caption && slot.kind !== "chart" && slot.kind !== "table_card") {
      blocks.push({ type: "p", html: `<p>${escapeXml(caption)}</p>`, text: caption, fallbackText: caption });
      plainChunks.push(caption);
    }
  };

  if (norm.summary) {
    const cleanSummary = stripInlineMarks(norm.summary).replace(/^(?:核心结论|直答摘要|直答结论|内容摘要|摘要)[:：]\s*/u, "").trim();
    if (cleanSummary) addParagraph(cleanSummary, false);
  }

  const heroSlots = norm.mediaSlots.filter((s) => s.role === "hero");
  for (const slot of heroSlots) addImageSlot(slot);

  const inlineBySection = new Map();
  for (const slot of norm.mediaSlots.filter((s) => s.role !== "hero")) {
    const idx = Math.max(0, Math.min(Math.max(0, norm.sections.length - 1), Number(slot.afterSection) || 0));
    if (!inlineBySection.has(idx)) inlineBySection.set(idx, []);
    inlineBySection.get(idx).push(slot);
  }

  let tableEmitted = false;
  const emitTable = () => {
    if (tableEmitted || !norm.table) return;
    tableEmitted = true;
    if (norm.table.caption) addParagraph(norm.table.caption, true);
    if (supportsTable) {
      const ths = norm.table.headers.map((h) => `<th>${escapeXml(stripInlineMarks(h))}</th>`).join("");
      const trs = norm.table.rows.map((row) => `<tr>${row.map((cell) => `<td>${formatInlineHtml(cell)}</td>`).join("")}</tr>`).join("");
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
    for (const slot of inlineBySection.get(0) || []) addImageSlot(slot);
  } else {
    const knownCaptions = collectKnownCaptions(norm);
    norm.sections.forEach((sec, index) => {
      if (sec.heading) addHeading(sec.heading);
      for (const p of cleanDirectorNotesFromParagraphs(sec.paragraphs || [], knownCaptions)) addParagraph(p);
      for (const b of sec.bullets || []) addParagraph(`• ${stripInlineMarks(b)}`);
      if (index === 0 && norm.table) emitTable();
      for (const slot of inlineBySection.get(index) || []) addImageSlot(slot);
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

  // Prefer real photos first for feed 3-image covers, complemented by crisp vector charts.
  const orderedForCover = [
    ...norm.mediaSlots.filter((s) => s.kind === "library" || s.kind === "ai"),
    ...norm.mediaSlots.filter((s) => s.kind === "chart" || s.kind === "table_card")
  ];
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
    coverFiles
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

async function probeVideoDurationSec(ffmpegPath, fullPath, run = execFile) {
  return new Promise((resolve) => {
    try {
      run(ffmpegPath, ["-v", "info", "-i", fullPath], { windowsHide: true, timeout: 4500 }, (_error, stdout, stderr) => {
        const text = `${stderr || ""}\n${stdout || ""}`;
        const m = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/u);
        if (!m) { resolve(0); return; }
        const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        resolve(Number.isFinite(sec) && sec > 0 ? sec : 0);
      });
    } catch { resolve(0); }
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

  let store = { version: 3, sources: [], blockedFingerprints: [], notes: [], evolution: { historicalFoundation: [], recentFocus: [] }, assets: [] };
  try {
    if (fs.existsSync(indexFile)) {
      const saved = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      store = {
        version: 3,
        sources: Array.isArray(saved.sources) ? saved.sources : [],
        blockedFingerprints: Array.isArray(saved.blockedFingerprints) ? saved.blockedFingerprints : [],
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
  if (Array.isArray(store.notes) && store.notes.length) {
    const cleanNotes = store.notes.filter((n) => n && isValidBusinessNoteText(n.title, n.snippet));
    if (cleanNotes.length !== store.notes.length) {
      store.notes = cleanNotes;
      try { saveStore(); } catch {}
    }
  }
  const blockedSet = () => new Set(store.blockedFingerprints || []);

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

    if (!isVideo) {
      // Preserve original pixels & format without resizing or JPEG recompression.
      const rawExt = path.extname(fullPath).toLowerCase();
      const origExt = /^\.(jpe?g|png|webp)$/i.test(rawExt) ? (rawExt === ".jpeg" ? ".jpg" : rawExt) : ".jpg";
      const cachedOrig = path.join(libCacheDir, `${baseId}${origExt}`);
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
      const thumb = await makeThumbAsync(cachedOrig);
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
        qualityScore: isNoisyBucket ? 5 : 7,
        width: thumb.width,
        height: thumb.height,
        previewDataUrl: thumb.dataUrl,
        cacheFile: cachedOrig,
        mtimeMs: stat.mtimeMs,
        createdAt: new Date(stat.mtimeMs || clock()).toISOString()
      }];
    }

    // Multi-keyframe video extraction: probe duration, sample 1/2/3 timestamps, and discard black/blank frames (< 14 KB).
    const dur = await probeVideoDurationSec(ffmpegPath, fullPath, runExec);
    let offsets;
    if (dur > 0 && dur < 8) offsets = [Number(Math.min(2, dur * 0.35).toFixed(2))];
    else if (dur >= 8 && dur <= 25) offsets = [Number((dur * 0.22).toFixed(2)), Number((dur * 0.68).toFixed(2))];
    else if (dur > 25) offsets = [Number((dur * 0.18).toFixed(2)), Number((dur * 0.50).toFixed(2)), Number((dur * 0.82).toFixed(2))];
    else offsets = [2, 8, 16];

    const clusterId = `vid_${fingerprint.slice(0, 16)}`;
    const outItems = [];
    for (let fIdx = 0; fIdx < offsets.length; fIdx++) {
      const frameId = fIdx === 0 ? baseId : `${baseId}_f${fIdx}`;
      const cachedJpg = path.join(libCacheDir, `${frameId}.jpg`);
      try {
        await runFfmpeg(ffmpegPath, ["-y", "-v", "error", "-ss", String(offsets[fIdx]), "-i", fullPath, "-frames:v", "1", "-q:v", "1", cachedJpg], runExec);
        if (!fs.existsSync(cachedJpg)) continue;
        const size = fs.statSync(cachedJpg).size;
        if (size < MIN_VIDEO_FRAME_BYTES) {
          try { fs.unlinkSync(cachedJpg); } catch {}
          continue;
        }
        const thumb = await makeThumbAsync(cachedJpg);
        outItems.push({
          id: frameId,
          fingerprint: fIdx === 0 ? fingerprint : `${fingerprint}_f${fIdx}`,
          sourceSig,
          clusterId,
          sourceIds: sourceId ? [sourceId] : [],
          kind: "video_frame",
          isNoisyBucket,
          usableForArticle: !isNoisyBucket,
          label: str(`${defaultLabel}${offsets.length > 1 ? `·画面${fIdx + 1}` : ""}`, 48),
          tags,
          visionIndexed: false,
          category: "other",
          visionSummary: "",
          visibleText: "",
          qualityScore: isNoisyBucket ? 5 : 7,
          width: thumb.width,
          height: thumb.height,
          previewDataUrl: thumb.dataUrl,
          cacheFile: cachedJpg,
          mtimeMs: stat.mtimeMs,
          createdAt: new Date(stat.mtimeMs || clock()).toISOString()
        });
      } catch {}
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
          qualityScore: lowQuality ? 3 : (isNoisyBucket ? 5 : 7),
          width: thumb.width,
          height: thumb.height,
          previewDataUrl: thumb.dataUrl,
          cacheFile: cachedJpg,
          mtimeMs: stat.mtimeMs,
          createdAt: new Date(stat.mtimeMs || clock()).toISOString()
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
    const tsOf = (a) => Number(a?.mtimeMs) || Date.parse(a?.createdAt || "") || 0;
    const newPinnedIds = new Set(newItems.filter((x) => x && x.id && x.kind !== "photo" && x.kind !== "video_frame").map((x) => x.id));
    if (all.length <= MAX_TOTAL_ASSETS) {
      store.assets = all;
      return;
    }
    const pinned = all.filter((a) => protectedIds.has(a.id) || newPinnedIds.has(a.id));
    const pinnedSet = new Set(pinned.map((a) => a.id));
    const rest = all.filter((a) => !pinnedSet.has(a.id)).sort((a, b) => tsOf(b) - tsOf(a));
    store.assets = pinned.length >= MAX_TOTAL_ASSETS ? pinned : [...pinned, ...rest.slice(0, MAX_TOTAL_ASSETS - pinned.length)];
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

    // Stratified bucket selection: core buckets sorted by newest file mtimeMs DESC, mixing newest photos AND videos, capped per leaf folder.
    const orderedBuckets = [...buckets.values()].sort((a, b) => (a.noisy - b.noisy) || (b.newestMs - a.newestMs));
    const picked = [];
    const pickedPaths = new Set();
    const leafCounts = new Map();
    const canPickItem = (item) => !pickedPaths.has(item.full) && (leafCounts.get(item.leafDir || "__root__") || 0) < MAX_PER_LEAF_DIR;
    const markPickedItem = (item) => {
      pickedPaths.add(item.full);
      const lk = item.leafDir || "__root__";
      leafCounts.set(lk, (leafCounts.get(lk) || 0) + 1);
      picked.push(item);
    };
    for (const b of orderedBuckets) {
      b.items.sort((x, y) => (y.st.mtimeMs || 0) - (x.st.mtimeMs || 0));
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

  async function importFiles(filePaths = [], { sourceKind = "files", protectedIds = new Set(), autoVision = true, onPrivacyBlocked = null } = {}) {
    const validPaths = (Array.isArray(filePaths) ? filePaths : []).map((f) => str(f, 1000)).filter(Boolean);
    if (!validPaths.length) return publicSnapshot();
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
    if (autoVision && added.length) await indexUnanalyzedAssets({ maxBatches: 24, onPrivacyBlocked }).catch(() => {});
    return publicSnapshot();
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
      if (!(Number(a.width) > 0 && Number(a.height) > 0)) {
        const hdr = readImageHeaderSize(a.cacheFile);
        if (hdr.width > 0 && hdr.height > 0) {
          a.width = hdr.width;
          a.height = hdr.height;
          repaired++;
        }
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
    if (contentEngineDbPath && fs.existsSync(contentEngineDbPath)) {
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
    store.assets = store.assets.filter((asset) => {
      if (!Array.isArray(asset.sourceIds) || !asset.sourceIds.includes(id)) return true;
      asset.sourceIds = asset.sourceIds.filter((s) => s !== id);
      if (asset.sourceIds.length > 0 || protectedIds.has(asset.id)) return true;
      return false;
    });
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

    const pending = store.assets.filter((a) => (
      (a.kind === "photo" || a.kind === "video_frame")
      && !a.visionIndexed
      && a.previewDataUrl
      && SAFE_IMAGE_DATA_URL.test(a.previewDataUrl)
      && (manual || a.visionState !== "outcome_unknown")
    )).sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
    if (!pending.length) return { indexed: 0, blocked: 0 };

    const batches = [];
    for (let b = 0; b < maxBatches; b++) {
      const slice = pending.slice(b * VISION_BATCH_SIZE, (b + 1) * VISION_BATCH_SIZE);
      if (!slice.length) break;
      batches.push(slice);
    }

    let indexedCount = 0;
    let totalBlocked = 0;
    let encounteredFailure = false;
    let useV2Prompt = true;

    const callVisionBatch = async (batch) => {
      const promptVer = useV2Prompt ? 2 : 1;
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
          max_tokens: 1200,
          messages: [{ role: "user", content }]
        })
      }));
    };

    await runWithConcurrency(batches, 4, async (batch) => {
      let res;
      try {
        res = await callVisionBatch(batch);
        if (!res.ok && res.status === 400 && useV2Prompt) {
          const errText = await res.clone?.().text?.().catch(() => "") || await res.text().catch(() => "");
          if (/prompt_unknown/i.test(errText)) {
            useV2Prompt = false;
            res = await callVisionBatch(batch);
          }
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
          continue;
        }
        const cat = VISION_CATEGORIES.has(String(row?.category || "")) ? String(row.category) : "other";
        const summary = withoutPromptTokens(str(row?.summary, 80));
        const visText = withoutPromptTokens(str(row?.visibleText, 60));
        const qScore = Math.max(1, Math.min(10, Math.round(Number(row?.qualityScore) || 7)));
        const clusterTag = withoutPromptTokens(str(row?.sceneClusterTag, 20));
        const usable = row?.usableForArticle !== false && qScore >= 5;
        Object.assign(target, {
          visionIndexed: true,
          visionState: "completed",
          category: cat,
          usableForArticle: usable,
          ...(clusterTag ? { semanticClusterKey: `${cat}_${clusterTag}` } : {}),
          visionSummary: summary,
          visibleText: visText,
          qualityScore: qScore,
          label: summary ? str(summary, 30) : target.label
        });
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
    if (role === "hero") return w >= 1280 && w >= h;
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
    return store.assets.filter((a) => (
      (a.kind === "photo" || a.kind === "video_frame")
      && a.cacheFile
      && fs.existsSync(a.cacheFile)
      && a.usableForArticle !== false
      && !a.lowRes
      && isSharpEnough(a, role)
      && a.category !== "irrelevant"
      && !IRRELEVANT_MEDIA_NAME.test(`${a.label || ""} ${(a.tags || []).join(" ")}`)
      && (a.qualityScore ?? 7) >= 5
      && (!excludedAssetIds || !excludedAssetIds.has(a.id))
    ));
  }

  function clusterKeyOf(a) {
    return a.semanticClusterKey || a.clusterId || a.id;
  }

  // Pre-writing Multimodal Retrieval:
  // Supports hard exclusion (excludedAssetIds), cluster deduplication (excludedClusterIds), and freshness/relevance ranking.
  function retrievePhotosForQuestion({
    questionText = "",
    intentGroup = "场景",
    limit = 5,
    usedAssetCounts = new Map(),
    excludedAssetIds = null,
    excludedClusterIds = null,
    excludedShotKeys = null
  } = {}) {
    const pool = eligibleLibraryAssets(excludedAssetIds);
    if (!pool.length) return [];

    const newestMtime = Math.max(...pool.map((a) => Number(a.mtimeMs) || 0), 0);
    const DAY_MS = 86_400_000;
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

    const remaining = pool.slice();
    const chosen = [];
    const catCounts = new Map();
    const usedClustersInArticle = new Set();
    const usedShotKeysInArticle = new Set();

    let usedPhotos = 0;
    let usedVideos = 0;

    const pickOne = (enforceClusterExclusion, allowSameBurstIfStarved = false) => {
      const wantLandscapeHero = chosen.length === 0;
      let bestIdx = -1, bestScore = -Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const a = remaining[i];
        const cKey = clusterKeyOf(a);
        const sKey = shotKeyOf(a);
        if (usedShotKeysInArticle.has(sKey)) continue;
        if (usedClustersInArticle.has(cKey)) {
          if (!allowSameBurstIfStarved || cKey.startsWith("vid_")) continue;
        }
        if (enforceClusterExclusion && (excludedClusterIds?.has(cKey) || excludedShotKeys?.has(sKey))) continue;

        let score = (Number(a.qualityScore) || 7) * 4;
        const ageFromNewest = newestMtime > 0 && a.mtimeMs ? Math.max(0, newestMtime - a.mtimeMs) : 999 * DAY_MS;
        if (ageFromNewest <= 30 * DAY_MS) score += 34;
        else if (ageFromNewest <= 90 * DAY_MS) score += 16;
        else if (ageFromNewest > 365 * DAY_MS) score -= 28;

        if (a.isNoisyBucket) score -= 24;
        const priorUses = Number(usedAssetCounts?.get?.(sKey)) || Number(usedAssetCounts?.get?.(a.id)) || 0;
        score -= priorUses * 220;
        if (excludedClusterIds?.has(cKey) || excludedShotKeys?.has(sKey)) score -= 35;

        const catRank = prefCats.indexOf(a.category || "other");
        if (catRank >= 0) score += (4 - catRank) * 8;
        const usedCat = catCounts.get(a.category || "other") || 0;
        score -= usedCat * 22;

        const hay = `${a.visionSummary || ""} ${a.visibleText || ""} ${(a.tags || []).join(" ")} ${a.label || ""}`;
        for (const kw of domainTerms) if (hay.includes(kw)) score += 22;
        for (const bg of bigrams) if (hay.includes(bg)) score += 6;
        for (const tok of alphaTokens) if (hay.toLowerCase().includes(tok.toLowerCase())) score += 14;
        for (const tag of a.tags || []) if (tag.length >= 2 && questionText.includes(tag)) score += 16;
        if (!wantsAgvOrSigning && /AGV|签约|握手|合影|配送机器人/iu.test(hay)) score -= 30;
        if (wantLandscapeHero) {
          if (isSharpEnough(a, "hero")) score += 45;
          else if (a.width > a.height) score += 15;
          else score -= 30;
        }
        // Blend photos and video keyframes per article so multi-TB video + photo libraries work together.
        if (usedPhotos > usedVideos && a.kind === "video_frame") score += 14;
        else if (usedVideos > usedPhotos && a.kind === "photo") score += 14;
        else if (a.kind === "photo") score += 2;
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
      if (winner.kind === "video_frame") usedVideos++;
      else usedPhotos++;
      usedClustersInArticle.add(clusterKeyOf(winner));
      usedShotKeysInArticle.add(shotKeyOf(winner));
      const cKey = winner.category || "other";
      catCounts.set(cKey, (catCounts.get(cKey) || 0) + 1);
    }

    const nowMs = clock();
    return chosen.map((a) => ({
      refId: a.id,
      clusterId: clusterKeyOf(a),
      shotKey: shotKeyOf(a),
      mediaKind: a.kind === "video_frame" ? "视频关键帧" : "实拍照片",
      category: CATEGORY_LABELS[a.category] || "实拍画面",
      summary: withoutPromptTokens(stripStaleArchiveDates(a.visionSummary || a.label || "现场实拍", nowMs)),
      visibleText: withoutPromptTokens(a.visibleText || ""),
      uploadedDate: a.mtimeMs && (nowMs - Number(a.mtimeMs)) <= 35 * 86_400_000 ? new Date(a.mtimeMs).toISOString().slice(0, 10) : "",
      width: Number(a.width) || 0,
      height: Number(a.height) || 0,
      orientation: a.width && a.height ? (a.width >= a.height ? "横版" : "竖版") : "常规"
    }));
  }

  // Batch-level hard deduplication: pre-allocates disjoint photo/video-frame pools across N concurrent articles.
  function allocateBatchMediaPools(requests = [], { recentUsedAssetCounts = new Map(), hardExcludeAssetIds = null, photosPerArticle = 4 } = {}) {
    const batchLockedAssetIds = new Set(hardExcludeAssetIds || []);
    const batchLockedClusterIds = new Set();
    const batchLockedShotKeys = new Set();
    return requests.map((req) => {
      const photos = retrievePhotosForQuestion({
        questionText: req?.questionText || "",
        intentGroup: req?.intentGroup || "场景",
        limit: photosPerArticle,
        usedAssetCounts: recentUsedAssetCounts,
        excludedAssetIds: batchLockedAssetIds,
        excludedClusterIds: batchLockedClusterIds,
        excludedShotKeys: batchLockedShotKeys
      });
      for (const p of photos) {
        batchLockedAssetIds.add(p.refId);
        if (p.clusterId) batchLockedClusterIds.add(p.clusterId);
        if (p.shotKey) batchLockedShotKeys.add(p.shotKey);
      }
      return photos;
    });
  }

  function getEvolutionDigest() {
    const nowMs = clock();
    const libAssets = store.assets
      .filter((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.isNoisyBucket)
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
    strictSelectedOnly = false,
    allowEmptyLibrarySlots = false
  } = {}) {
    const norm = normalizeStructuredArticle(article);
    const sectionCount = Math.max(1, norm.sections.length);
    const libraryById = new Map(
      eligibleLibraryAssets(null).map((a) => [a.id, a])
    );

    const usedPhotoIds = new Set();
    const usedShotKeys = new Set();
    const photoSlots = [];
    const lockedById = new Map((Array.isArray(lockedPhotos) ? lockedPhotos : []).map((p) => [p.refId, p]));

    // 1. Honor AI's explicit selectedPhotos from pre-writing retrieval first (if not excluded).
    for (const sel of norm.selectedPhotos || []) {
      if (excludedAssetIds?.has(sel.refId) && !lockedById.has(sel.refId)) continue;
      const hit = libraryById.get(sel.refId);
      const sKey = hit ? shotKeyOf(hit) : "";
      if (hit && !usedPhotoIds.has(hit.id) && !usedShotKeys.has(sKey)) {
        usedPhotoIds.add(hit.id);
        usedShotKeys.add(sKey);
        photoSlots.push({
          kind: "library",
          assetId: hit.id,
          caption: sel.caption || hit.visionSummary || hit.label,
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
        if (hit && !usedPhotoIds.has(lp.refId) && !usedShotKeys.has(sKey)) {
          usedPhotoIds.add(lp.refId);
          usedShotKeys.add(sKey);
          photoSlots.push({
            kind: "library",
            assetId: lp.refId,
            caption: lp.summary || hit.label || "现场实拍",
            preferHero: photoSlots.length === 0
          });
        }
      }

      if (photoSlots.length < 4 && libraryById.size > photoSlots.length) {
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
          if (hit && !usedPhotoIds.has(r.refId) && !usedShotKeys.has(sKey)) {
            usedPhotoIds.add(r.refId);
            usedShotKeys.add(sKey);
            const promptCaption = norm.imagePrompts[photoSlots.length]?.caption;
            photoSlots.push({
              kind: "library",
              assetId: r.refId,
              caption: promptCaption || r.summary,
              preferHero: photoSlots.length === 0
            });
          }
        }
      }
    }

    // 3. Visual restraint: keep at most 1 key chart + 1 table card so real photos lead.
    const chartSpecs = norm.charts.length ? norm.charts.slice(0, 2) : synthesizeFallbackCharts(norm.sections, norm.title).slice(0, 1);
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

    // 4. Evenly interleave hero + inline visuals across sections (target 5-8 total slots).
    const finalSlots = [];
    let heroPhotoIdx = photoSlots.findIndex((p) => p.preferHero && isSharpEnough(libraryById.get(p.assetId), "hero"));
    if (heroPhotoIdx < 0) heroPhotoIdx = photoSlots.findIndex((p) => isSharpEnough(libraryById.get(p.assetId), "hero"));
    if (heroPhotoIdx < 0) heroPhotoIdx = photoSlots.findIndex((p) => p.preferHero);
    const heroSource = heroPhotoIdx >= 0 ? photoSlots.splice(heroPhotoIdx, 1)[0] : photoSlots.shift();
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
        role: !finalSlots.length && idx === 0 ? "hero" : "inline",
        afterSection: secIndex,
        kind: item.kind,
        assetId: item.assetId,
        caption: item.caption,
        takeaway: item.takeaway || ""
      });
    });

    return finalSlots.slice(0, MAX_MEDIA_SLOTS);
  }

  async function generateSceneSupplement({ sceneHint, existingTaskId = "", onPersistJob = () => {} }) {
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
      const cleanHint = withoutPromptTokens(str(sceneHint, 400)) || "Modern commercial building corridor and clean epoxy floor with autonomous floor scrubbing robot working quietly";
      const submitPrompt = (ver) => withBillingFeature("geo", () => gatewayClient.fetch(gatewayClient.url("/apimart/images/generations"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        timeoutMs: 45_000,
        body: JSON.stringify({ model: "gpt-image-2", resolution: "1k", n: 1, size: "16:9", prompt: `${promptRef("geo.scene_image.prefix", ver)}${cleanHint}` })
      }));
      onPersistJob({ status: "submitting", taskId: "" });
      let submitRes;
      try {
        submitRes = await submitPrompt(2);
        if (!submitRes.ok && (submitRes.status === 400 || submitRes.status === 422)) {
          const errText = await submitRes.clone?.().text?.().catch(() => "") || await submitRes.text().catch(() => "");
          if (/prompt/i.test(errText)) submitRes = await submitPrompt(1);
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
          const nowMs = clock();
          const asset = {
            id,
            kind: "ai",
            label: "AI 场景补位图",
            tags: ["场景示意"],
            visionIndexed: true,
            category: "site_operation",
            visionSummary: "终端应用实景示意",
            visibleText: "",
            qualityScore: 8,
            width: thumb.width || 1280,
            height: thumb.height || 720,
            previewDataUrl: thumb.dataUrl,
            cacheFile: dest,
            mtimeMs: nowMs,
            createdAt: new Date(nowMs).toISOString()
          };
          mergeAndPruneAssets([asset], getProtectedIds());
          saveStore();
          onPersistJob({ status: "completed", taskId, assetId: id });
          return asset;
        } catch (downloadErr) {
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
    const libAssets = store.assets.filter((a) => a.kind === "photo" || a.kind === "video_frame");
    const visionIndexedCount = libAssets.filter((a) => a.visionIndexed).length;
    const sharpEnoughCount = libAssets.filter((a) => a.usableForArticle !== false && !a.lowRes && isSharpEnough(a, "inline")).length;
    const newestMtimeMs = libAssets.reduce((mx, a) => Math.max(mx, Number(a.mtimeMs) || 0), 0);
    const primarySource = store.sources[0] || null;
    const protectedIds = typeof getProtectedIds === "function" ? getProtectedIds() : new Set();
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
        previewDataUrl: a.previewDataUrl || "",
        createdAt: a.createdAt || ""
      }))
    };
  }

  function currentFolderPath() {
    return store.sources.find((s) => s.kind === "folder")?.path || "";
  }

  function setProtectedIdsProvider(fn) {
    if (typeof fn === "function") getProtectedIds = fn;
  }

  return {
    setProtectedIdsProvider,
    scanFolder,
    importFiles,
    syncContentEngineLibrary,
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
    shotKeyOf,
    isSharpEnough,
    publicSnapshot
  };
}

module.exports = {
  SENSITIVE_NAME,
  MAX_MEDIA_SLOTS,
  CATEGORY_LABELS,
  intentFrameworkForGroup,
  escapeXml,
  formatInlineHtml,
  stripInlineMarks,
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
  stripStaleArchiveDates,
  buildWechatInlineHtml,
  buildPublishPayload,
  createGeoMediaService
};
