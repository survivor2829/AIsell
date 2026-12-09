// Read-only access to the logged-in WeChat 4 databases, used as receipts: who wrote, what was
// sent, whether a Moments post exists. WeChat keeps writing, so every read decrypts a fresh copy
// in memory - main file plus its WAL - and never touches the original files.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { decompress } = require("./vendor/fzstd.cjs");
const { openDatabase } = require("./sqlite-reader.cjs");

const PAGE_SIZE = 4096;
const SALT_SIZE = 16;
const RESERVE = 80;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "binary");
const DB_KEY_FILE = "wechat-db-key.bin";
const derivedKeys = new Map();
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// WeChat 4 stores longer message bodies zstd-compressed (WCDB_CT_* = 4); short ones as text.
function messageText(value) {
  if (typeof value === "string") return value;
  if (!Buffer.isBuffer(value)) return "";
  const raw = value.subarray(0, 4).equals(ZSTD_MAGIC) ? Buffer.from(decompress(value)) : value;
  return raw.toString("utf8");
}

// The master key saved by contact sync, encrypted for the current Windows user (DPAPI).
function loadMasterKey(contactSyncDir) {
  const file = path.join(String(contactSyncDir || ""), DB_KEY_FILE);
  if (!fs.existsSync(file)) return null;
  const script = "Add-Type -AssemblyName System.Security; $in = [Console]::In.ReadToEnd().Trim(); "
    + "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))";
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { input: fs.readFileSync(file).toString("base64"), encoding: "utf8", windowsHide: true, timeout: 15000 });
  if (result.status !== 0 || !result.stdout) return null;
  try {
    const parsed = JSON.parse(Buffer.from(result.stdout.trim(), "base64").toString("utf8"));
    return /^[a-f0-9]{64}$/u.test(parsed.key) ? { key: parsed.key, account: String(parsed.account || "") } : null;
  } catch { return null; }
}

// SQLCipher 4: each database derives its page key from the master key and its own salt.
function pageKey(masterKeyHex, salt) {
  const id = `${masterKeyHex.slice(0, 8)}:${salt.toString("hex")}`;
  if (!derivedKeys.has(id)) derivedKeys.set(id, crypto.pbkdf2Sync(Buffer.from(masterKeyHex, "hex"), salt, 256000, 32, "sha512"));
  return derivedKeys.get(id);
}

function pageMatchesKey(page, key, salt, pageNumber) {
  const macKey = crypto.pbkdf2Sync(key, Buffer.from([...salt].map((byte) => byte ^ 0x3a)), 2, 32, "sha512");
  const start = pageNumber === 1 ? SALT_SIZE : 0;
  const number = Buffer.alloc(4); number.writeUInt32LE(pageNumber, 0);
  const actual = crypto.createHmac("sha512", macKey).update(page.subarray(start, PAGE_SIZE - RESERVE + 16)).update(number).digest();
  return crypto.timingSafeEqual(actual, page.subarray(PAGE_SIZE - 64, PAGE_SIZE));
}

function decryptPage(page, key, pageNumber) {
  const iv = page.subarray(PAGE_SIZE - RESERVE, PAGE_SIZE - RESERVE + 16);
  const encrypted = pageNumber === 1 ? page.subarray(SALT_SIZE, PAGE_SIZE - RESERVE) : page.subarray(0, PAGE_SIZE - RESERVE);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return pageNumber === 1 ? Buffer.concat([SQLITE_HEADER, plain, Buffer.alloc(RESERVE)]) : Buffer.concat([plain, Buffer.alloc(RESERVE)]);
}

// Decrypt the main file, then replay committed WAL frames (the newest data lives there).
function decryptDatabase(dbPath, masterKeyHex) {
  const input = fs.readFileSync(dbPath);
  if (input.length < PAGE_SIZE) return null;
  const salt = input.subarray(0, SALT_SIZE);
  const key = pageKey(masterKeyHex, salt);
  if (!pageMatchesKey(input.subarray(0, PAGE_SIZE), key, salt, 1)) return null;
  const pages = [];
  for (let index = 0; index * PAGE_SIZE < input.length; index += 1) {
    let page = input.subarray(index * PAGE_SIZE, (index + 1) * PAGE_SIZE);
    if (page.length < PAGE_SIZE) page = Buffer.concat([page, Buffer.alloc(PAGE_SIZE - page.length)]);
    pages[index] = decryptPage(page, key, index + 1);
  }
  const walPath = `${dbPath}-wal`;
  if (fs.existsSync(walPath)) {
    const wal = fs.readFileSync(walPath);
    if (wal.length >= 32 && wal.readUInt32BE(8) === PAGE_SIZE) {
      const salt1 = wal.readUInt32BE(16), salt2 = wal.readUInt32BE(20);
      const pending = new Map();
      let committedSize = 0;
      for (let offset = 32; offset + 24 + PAGE_SIZE <= wal.length; offset += 24 + PAGE_SIZE) {
        if (wal.readUInt32BE(offset + 8) !== salt1 || wal.readUInt32BE(offset + 12) !== salt2) break;
        const pageNumber = wal.readUInt32BE(offset);
        pending.set(pageNumber, wal.subarray(offset + 24, offset + 24 + PAGE_SIZE));
        const commit = wal.readUInt32BE(offset + 4);
        if (commit) {
          for (const [number, page] of pending) pages[number - 1] = decryptPage(page, key, number);
          pending.clear();
          committedSize = commit;
        }
      }
      if (committedSize) pages.length = committedSize;
    }
  }
  for (let index = 0; index < pages.length; index += 1) if (!pages[index]) pages[index] = Buffer.alloc(PAGE_SIZE);
  return openDatabase(Buffer.concat(pages));
}

// The key file only changes when contact sync captures a new key, so it is unwrapped once per change.
function cachedKeyLoader(contactSyncDir) {
  let stamp = null, cached = null;
  return () => {
    let mtime = 0;
    try { mtime = fs.statSync(path.join(String(contactSyncDir || ""), DB_KEY_FILE)).mtimeMs; } catch { return null; }
    if (mtime !== stamp) { cached = loadMasterKey(contactSyncDir); stamp = cached ? mtime : null; }
    return cached;
  };
}

// The account folder is "<wxid>_<4 hex>"; the wxid is who our own posts and messages belong to.
function selfUsernameOf(accountDir) {
  return path.basename(String(accountDir || "")).replace(/_[0-9a-f]{4}$/u, "");
}

const unescapeXml = (value) => String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, "$1")
  .replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, "\"").replace(/&apos;/gu, "'").replace(/&amp;/gu, "&");

function createWechatDb({ accountDir, contactSyncDir, loadKey = cachedKeyLoader(contactSyncDir), selfUsername = selfUsernameOf(accountDir) }) {
  const master = loadKey;
  const storage = () => path.join(String(accountDir || ""), "db_storage");
  const open = (relative, requireStableFiles = false) => {
    const key = master();
    const file = path.join(storage(), relative);
    if (!key || !fs.existsSync(file)) return null;
    try {
      if (!requireStableFiles) return decryptDatabase(file, key.key);
      const stamp = () => [file, `${file}-wal`].map(filename => {
        const stat = fs.statSync(filename, { bigint: true, throwIfNoEntry: false });
        return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "";
      }).join("/");
      const before = stamp();
      const db = decryptDatabase(file, key.key);
      // A checkpoint may replace pages between reads of the base and the WAL.
      return stamp() === before ? db : null;
    } catch { return null; }
  };
  const tableFor = (username) => "Msg_" + crypto.createHash("md5").update(String(username)).digest("hex");
  const messageShards = () => {
    try { return fs.readdirSync(path.join(storage(), "message")).filter((name) => /^message_\d+\.db$/u.test(name)); } catch { return []; }
  };
  // Any read problem (no key, WeChat mid-write, unknown layout) answers null: "unknown", so the
  // caller keeps its screen-based check instead of failing.
  const guarded = (query) => (...args) => { try { return query(...args); } catch { return null; } };
  function messagesWith(username, sinceSeconds = 0) {
    if (!master()) return null;
    const rows = [];
    for (const shard of messageShards()) {
      const db = open(path.join("message", shard));
      if (!db) continue;
      const table = tableFor(username);
      if (!db.tables().includes(table)) continue;
      const senders = [...db.rows("Name2Id")].map((row) => row.user_name);
      for (const row of db.rows(table)) {
        if (Number(row.create_time) < sinceSeconds) continue;
        rows.push({ createTime: Number(row.create_time), localType: row.local_type, status: row.status,
          sender: senders[Number(row.real_sender_id) - 1] || "", content: messageText(row.message_content) });
      }
    }
    return rows.sort((left, right) => left.createTime - right.createTime);
  }
  return {
    available: () => Boolean(master()),
    // Sessions with unread messages: { username, unread, lastTimestamp, summary }.
    unreadSessions: guarded(() => {
      const db = open(path.join("session", "session.db"));
      if (!db) return null;
      return [...db.rows("SessionTable")].filter((row) => Number(row.unread_count) > 0)
        .map((row) => ({ username: row.username, unread: Number(row.unread_count), lastTimestamp: Number(row.last_timestamp), summary: String(row.summary || "") }));
    }),
    // Chats with any activity since a moment (seconds): { username, unread, lastTimestamp }.
    recentSessions: guarded((sinceSeconds) => {
      const db = open(path.join("session", "session.db"));
      if (!db) return null;
      return [...db.rows("SessionTable")].filter((row) => Number(row.last_timestamp) >= sinceSeconds)
        .map((row) => ({ username: row.username, unread: Number(row.unread_count), lastTimestamp: Number(row.last_timestamp) }));
    }),
    // Missing, ambiguous or unsupported records give no evidence of a friendship change.
    contactFriendState: guarded(({ wechatAccountId, wechatId, wxid } = {}) => {
      const alias = String(wechatId || "").trim().toLowerCase();
      const account = String(wechatAccountId || "");
      const username = String(wxid || "");
      if (!alias || !account || !username || account !== path.basename(accountDir) || master()?.account !== account) return null;
      const db = open(path.join("contact", "contact.db"), true);
      if (!db) return null;
      const matches = [...db.rows("contact")].filter(row => String(row.alias || "").toLowerCase() === alias);
      if (matches.length !== 1 || matches[0].username !== username) return null;
      const row = matches[0];
      if (row.verify_flag !== 0 || row.chat_room_type !== 0 || /@|^gh_/iu.test(username)) return null;
      if (row.local_type === 1 && row.delete_flag === 0) return "friend";
      if (row.local_type === 3 && row.delete_flag === 0) return "not_friend";
      return null;
    }),
    messagesWith: guarded(messagesWith),
    // Messages the logged-in account sent in this one-to-one chat since a moment (seconds); in a
    // private chat every message not from the contact is ours.
    sentTo: guarded((username, sinceSeconds) => {
      const rows = messagesWith(username, sinceSeconds);
      return rows && rows.filter((row) => row.sender && row.sender !== username);
    }),
    // true: WeChat recorded this text (or an image) to the contact; false: it did not; null: unknown.
    confirmSent: guarded((username, sinceSeconds, { kind = "text", text = "" } = {}) => {
      const rows = messagesWith(username, sinceSeconds);
      if (!rows) return null;
      const squash = (value) => String(value || "").replace(/\s+/gu, "");
      const wanted = squash(text);
      return rows.some((row) => row.sender && row.sender !== username
        && (kind === "image" ? row.localType === 3 : row.localType === 1 && Boolean(wanted) && squash(row.content) === wanted));
    }),
    // The logged-in account's own Moments posts since a moment (seconds): { tid, createTime, text }.
    myMoments: guarded((sinceSeconds = 0) => {
      const db = open(path.join("sns", "sns.db"));
      if (!db) return null;
      return [...db.rows("SnsTimeLine")].filter((row) => row.user_name === selfUsername).map((row) => {
        const xml = String(row.content || "");
        return { tid: String(row.tid), createTime: Number(/<createTime>(\d+)<\/createTime>/u.exec(xml)?.[1] || 0),
          text: unescapeXml(/<contentDesc>([\s\S]*?)<\/contentDesc>/u.exec(xml)?.[1]) };
      }).filter((post) => post.createTime >= sinceSeconds);
    }),
    // true: WeChat recorded our like ("like") or this exact comment ("comment") on someone's
    // post since then; false: not (yet); null: unknown. Each post's XML keeps its likes
    // (type 1) and comments (type 2) as <user_comment> entries with our username.
    momentInteraction: guarded((kind, sinceSeconds, { text = "" } = {}) => {
      const type = kind === "like" ? "1" : kind === "comment" ? "2" : "";
      const wanted = String(text || "").replace(/\s+/gu, "");
      if (!type || !selfUsername || (type === "2" && !wanted)) return null;
      const db = open(path.join("sns", "sns.db"));
      if (!db) return null;
      const own = `<username>${selfUsername}</username>`;
      const field = (entry, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(entry)?.[1] ?? "";
      for (const row of db.rows("SnsTimeLine")) {
        const xml = String(row.content || "");
        if (row.user_name === selfUsername || !xml.includes(own)) continue;
        for (const [, entry] of xml.matchAll(/<user_comment>([\s\S]*?)<\/user_comment>/gu)) {
          if (!entry.includes(own) || field(entry, "type") !== type || field(entry, "b_deleted") === "1") continue;
          if (Number(field(entry, "create_time")) < sinceSeconds) continue;
          if (type === "1" || unescapeXml(field(entry, "content")).replace(/\s+/gu, "") === wanted) return true;
        }
      }
      return false;
    }),
    // true: a post of ours since then starts like this text; false: none does; null: unknown.
    postedMoment: guarded((text, sinceSeconds) => {
      const head = String(text || "").replace(/\s+/gu, "").slice(0, 30);
      if (!head || !selfUsername) return null;
      const db = open(path.join("sns", "sns.db"));
      if (!db) return null;
      return [...db.rows("SnsTimeLine")].some((row) => {
        if (row.user_name !== selfUsername) return false;
        const xml = String(row.content || "");
        return Number(/<createTime>(\d+)<\/createTime>/u.exec(xml)?.[1] || 0) >= sinceSeconds
          && unescapeXml(/<contentDesc>([\s\S]*?)<\/contentDesc>/u.exec(xml)?.[1]).replace(/\s+/gu, "").startsWith(head);
      });
    }),
    // Single-decrypt snapshot of our Moments posts (likes/comments received) and our interactions on others' posts.
    momentsSnapshot: guarded((sinceSeconds = 0) => {
      const db = open(path.join("sns", "sns.db"));
      if (!db) return null;
      const field = (entry, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(entry)?.[1] ?? "";
      const parseComments = (xml) => {
        const items = [];
        for (const [, entry] of xml.matchAll(/<user_comment>([\s\S]*?)<\/user_comment>/gu)) {
          if (field(entry, "b_deleted") === "1") continue;
          const username = String(field(entry, "username") || "").trim();
          const type = String(field(entry, "type") || "").trim();
          const createTime = Number(field(entry, "create_time") || 0);
          const content = type === "2" ? unescapeXml(field(entry, "content")) : "";
          if (username && (type === "1" || type === "2")) items.push({ username, type, createTime, content });
        }
        return items;
      };
      const ownMarker = selfUsername ? `<username>${selfUsername}</username>` : "";
      const ownPosts = [];
      const myInteractions = [];
      for (const row of db.rows("SnsTimeLine")) {
        const xml = String(row.content || "");
        const postCreateTime = Number(/<createTime>(\d+)<\/createTime>/u.exec(xml)?.[1] || 0);
        if (selfUsername && row.user_name === selfUsername) {
          if (postCreateTime < sinceSeconds) continue;
          const parsed = parseComments(xml);
          const text = unescapeXml(/<contentDesc>([\s\S]*?)<\/contentDesc>/u.exec(xml)?.[1]);
          const likes = parsed.filter((c) => c.type === "1" && c.username !== selfUsername).map(({ username, createTime }) => ({ username, createTime }));
          const comments = parsed.filter((c) => c.type === "2" && c.username !== selfUsername).map(({ username, content, createTime }) => ({ username, content, createTime }));
          ownPosts.push({ tid: String(row.tid), createTime: postCreateTime, text, likes, comments });
        } else if (ownMarker && row.user_name !== selfUsername && xml.includes(ownMarker)) {
          const parsed = parseComments(xml);
          const myLikes = parsed.filter((c) => c.username === selfUsername && c.type === "1" && c.createTime >= sinceSeconds);
          const myComments = parsed.filter((c) => c.username === selfUsername && c.type === "2" && c.createTime >= sinceSeconds);
          if (!myLikes.length && !myComments.length) continue;
          const firstInteractionAt = Math.min(...[...myLikes, ...myComments].map((c) => c.createTime));
          const firstCommentAt = myComments.length ? Math.min(...myComments.map((c) => c.createTime)) : null;
          const replyAfter = firstCommentAt ?? firstInteractionAt;
          const authorUsername = String(row.user_name || "");
          const replyBacks = parsed
            .filter((c) => c.type === "2" && c.username !== selfUsername && c.createTime > replyAfter)
            .map(({ username, content, createTime }) => ({ username, content, createTime, isAuthor: username === authorUsername }));
          myInteractions.push({
            tid: String(row.tid),
            authorUsername,
            postCreateTime,
            myLikesCount: myLikes.length,
            myCommentsCount: myComments.length,
            firstInteractionAt,
            firstCommentAt,
            replyBacks
          });
        }
      }
      return { selfUsername, ownPosts, myInteractions };
    })
  };
}

// Receipts for the WeChat account contact sync last captured (<dataRoot>/contact_sync), or null
// when there is no synced account yet.
const receiptCache = new Map();
function receiptsForDataRoot(dataRoot) {
  const syncDir = path.join(String(dataRoot || ""), "contact_sync");
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(syncDir, "state.json"), "utf8")); } catch { return null; }
  const root = String(state?.wechat_root || ""), account = String(state?.account_name || "");
  if (!root || !account || /[\\/]|^\.\.?$/u.test(account)) return null;
  const id = `${syncDir}|${root}|${account}`;
  if (!receiptCache.has(id)) receiptCache.set(id, createWechatDb({ accountDir: path.join(root, account), contactSyncDir: syncDir }));
  return receiptCache.get(id);
}

module.exports = { createWechatDb, decryptDatabase, loadMasterKey, receiptsForDataRoot, selfUsernameOf, DB_KEY_FILE };
