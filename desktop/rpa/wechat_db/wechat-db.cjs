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

function indexCommittedWalFrames(walSize, readHeader, readFrameHeader) {
  const committed = new Map();
  let committedSize = 0;
  if (walSize < 32) return { committed, committedSize };
  const header = readHeader();
  if (!header || header.length < 32 || header.readUInt32BE(8) !== PAGE_SIZE) return { committed, committedSize };
  const salt1 = header.readUInt32BE(16), salt2 = header.readUInt32BE(20);
  const frameSize = 24 + PAGE_SIZE;
  const pending = new Map();
  for (let offset = 32; offset + frameSize <= walSize; offset += frameSize) {
    const frame = readFrameHeader(offset);
    if (!frame || frame.length < 24) break;
    if (frame.readUInt32BE(8) !== salt1 || frame.readUInt32BE(12) !== salt2) break;
    const pageNumber = frame.readUInt32BE(0);
    pending.set(pageNumber, offset + 24);
    const commit = frame.readUInt32BE(4);
    if (commit) {
      for (const [number, dataOffset] of pending) committed.set(number, dataOffset);
      pending.clear();
      committedSize = commit;
    }
  }
  if (committedSize) {
    for (const pageNumber of [...committed.keys()]) {
      if (pageNumber > committedSize) committed.delete(pageNumber);
    }
  } else {
    committed.clear();
  }
  return { committed, committedSize };
}

// Decrypt page-by-page on demand directly from file descriptors, closing them cleanly on close().
function openLazyDatabase(dbPath, masterKeyHex) {
  let dbFd = null;
  let walFd = null;
  const close = () => {
    if (walFd !== null) { try { fs.closeSync(walFd); } catch {} walFd = null; }
    if (dbFd !== null) { try { fs.closeSync(dbFd); } catch {} dbFd = null; }
  };
  try {
    dbFd = fs.openSync(dbPath, "r");
    const dbSize = fs.fstatSync(dbFd).size;
    if (dbSize < PAGE_SIZE) { close(); return null; }
    const page1Raw = Buffer.allocUnsafe(PAGE_SIZE);
    if (fs.readSync(dbFd, page1Raw, 0, PAGE_SIZE, 0) < PAGE_SIZE) { close(); return null; }
    const salt = page1Raw.subarray(0, SALT_SIZE);
    const key = pageKey(masterKeyHex, salt);
    if (!pageMatchesKey(page1Raw, key, salt, 1)) { close(); return null; }

    let walCommitted = new Map();
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      walFd = fs.openSync(walPath, "r");
      const walSize = fs.fstatSync(walFd).size;
      const hdrBuf = Buffer.allocUnsafe(32);
      const frameHdr = Buffer.allocUnsafe(24);
      const indexed = indexCommittedWalFrames(
        walSize,
        () => (fs.readSync(walFd, hdrBuf, 0, 32, 0) === 32 ? hdrBuf : null),
        (offset) => (fs.readSync(walFd, frameHdr, 0, 24, offset) === 24 ? frameHdr : null)
      );
      walCommitted = indexed.committed;
      if (!walCommitted.size) {
        try { fs.closeSync(walFd); } catch {}
        walFd = null;
      }
    }

    const pageCache = new Map();
    const getPage = (pageNumber) => {
      if (pageCache.has(pageNumber)) return pageCache.get(pageNumber);
      let rawPage = null;
      if (walFd !== null && walCommitted.has(pageNumber)) {
        rawPage = Buffer.alloc(PAGE_SIZE);
        fs.readSync(walFd, rawPage, 0, PAGE_SIZE, walCommitted.get(pageNumber));
      } else if (pageNumber === 1) {
        rawPage = page1Raw;
      } else {
        const fileOffset = (pageNumber - 1) * PAGE_SIZE;
        if (fileOffset >= dbSize || fileOffset < 0) {
          const blank = Buffer.alloc(PAGE_SIZE);
          pageCache.set(pageNumber, blank);
          return blank;
        }
        rawPage = Buffer.alloc(PAGE_SIZE);
        fs.readSync(dbFd, rawPage, 0, Math.min(PAGE_SIZE, dbSize - fileOffset), fileOffset);
      }
      const plain = decryptPage(rawPage, key, pageNumber);
      pageCache.set(pageNumber, plain);
      return plain;
    };
    return openDatabase({ getPage, close });
  } catch (error) {
    close();
    throw error;
  }
}

// Decrypt the main file lazily per page, replaying committed WAL offsets (the newest data lives there).
function decryptDatabase(dbPath, masterKeyHex) {
  const input = fs.readFileSync(dbPath);
  if (input.length < PAGE_SIZE) return null;
  const salt = input.subarray(0, SALT_SIZE);
  const key = pageKey(masterKeyHex, salt);
  if (!pageMatchesKey(input.subarray(0, PAGE_SIZE), key, salt, 1)) return null;
  const walPath = `${dbPath}-wal`;
  const wal = fs.existsSync(walPath) ? fs.readFileSync(walPath) : null;
  const walCommitted = wal
    ? indexCommittedWalFrames(
        wal.length,
        () => wal.subarray(0, 32),
        (offset) => wal.subarray(offset, offset + 24)
      ).committed
    : new Map();
  const pageCache = new Map();
  const getPage = (pageNumber) => {
    if (pageCache.has(pageNumber)) return pageCache.get(pageNumber);
    let rawPage = null;
    if (wal && walCommitted.has(pageNumber)) {
      const start = walCommitted.get(pageNumber);
      rawPage = wal.subarray(start, start + PAGE_SIZE);
    } else {
      const start = (pageNumber - 1) * PAGE_SIZE;
      if (start >= input.length || start < 0) {
        const blank = Buffer.alloc(PAGE_SIZE);
        pageCache.set(pageNumber, blank);
        return blank;
      }
      rawPage = input.subarray(start, Math.min(input.length, start + PAGE_SIZE));
    }
    if (rawPage.length < PAGE_SIZE) rawPage = Buffer.concat([rawPage, Buffer.alloc(PAGE_SIZE - rawPage.length)]);
    const plain = decryptPage(rawPage, key, pageNumber);
    pageCache.set(pageNumber, plain);
    return plain;
  };
  return openDatabase({ getPage });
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
  const withOpen = (relative, fn, requireStableFiles = false) => {
    const key = master();
    const file = path.join(storage(), relative);
    if (!key || !fs.existsSync(file)) return null;
    const stamp = () => [file, `${file}-wal`].map(filename => {
      const stat = fs.statSync(filename, { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "";
    }).join("/");
    const before = requireStableFiles ? stamp() : "";
    let db = null;
    try { db = openLazyDatabase(file, key.key); } catch { return null; }
    if (!db) return null;
    try {
      const result = fn(db);
      // A checkpoint may replace pages between reads of the base and the WAL.
      return requireStableFiles && stamp() !== before ? null : result;
    } finally {
      db.close?.();
    }
  };
  const tableFor = (username) => "Msg_" + crypto.createHash("md5").update(String(username)).digest("hex");
  const messageShards = () => {
    try { return fs.readdirSync(path.join(storage(), "message")).filter((name) => /^message_\d+\.db$/u.test(name)); } catch { return []; }
  };
  // Any read problem (no key, WeChat mid-write, unknown layout) answers null: "unknown", so the
  // caller keeps its screen-based check instead of failing.
  const guarded = (query) => (...args) => { try { return query(...args); } catch { return null; } };
  function normalizeMessageRequests(requests) {
    const byUser = new Map();
    if (Array.isArray(requests)) {
      for (const item of requests) {
        if (!item) continue;
        const username = String(typeof item === "string" ? item : item.username || item.wxid || "").trim();
        if (!username) continue;
        const since = Number(typeof item === "string" ? 0 : item.sinceSeconds ?? item.sinceSec ?? 0);
        const safeSince = Number.isFinite(since) ? since : 0;
        const prev = byUser.get(username);
        if (prev === undefined || safeSince < prev) byUser.set(username, safeSince);
      }
    } else if (requests && typeof requests === "object") {
      for (const [rawUser, rawSince] of Object.entries(requests)) {
        const username = String(rawUser || "").trim();
        if (!username) continue;
        const since = Number(rawSince || 0);
        byUser.set(username, Number.isFinite(since) ? since : 0);
      }
    }
    return byUser;
  }
  function messagesForUsers(requests) {
    if (!master()) return null;
    const reqMap = normalizeMessageRequests(requests);
    const results = {};
    for (const username of reqMap.keys()) results[username] = [];
    if (reqMap.size === 0) return results;
    const userEntries = [...reqMap.entries()].map(([username, sinceSeconds]) => ({
      username,
      sinceSeconds,
      table: tableFor(username)
    }));
    for (const shard of messageShards()) {
      withOpen(path.join("message", shard), (db) => {
        const tableSet = new Set(db.tables());
        const matched = userEntries.filter((entry) => tableSet.has(entry.table));
        if (!matched.length) return;
        const senders = [...db.rows("Name2Id")].map((row) => row.user_name);
        for (const entry of matched) {
          const list = results[entry.username];
          for (const row of db.rows(entry.table)) {
            if (Number(row.create_time) < entry.sinceSeconds) continue;
            list.push({
              createTime: Number(row.create_time),
              localType: row.local_type,
              status: row.status,
              sender: senders[Number(row.real_sender_id) - 1] || "",
              content: messageText(row.message_content)
            });
          }
        }
      });
    }
    for (const list of Object.values(results)) {
      list.sort((left, right) => left.createTime - right.createTime);
    }
    return results;
  }
  function messagesWith(username, sinceSeconds = 0) {
    const key = String(username || "").trim();
    if (!key) return master() ? [] : null;
    const map = messagesForUsers([{ username: key, sinceSeconds }]);
    return map ? (map[key] || []) : null;
  }
  return {
    available: () => Boolean(master()),
    // Sessions with unread messages: { username, unread, lastTimestamp, summary }.
    unreadSessions: guarded(() => withOpen(path.join("session", "session.db"), (db) => (
      [...db.rows("SessionTable")].filter((row) => Number(row.unread_count) > 0)
        .map((row) => ({ username: row.username, unread: Number(row.unread_count), lastTimestamp: Number(row.last_timestamp), summary: String(row.summary || "") }))
    ))),
    // Chats with any activity since a moment (seconds): { username, unread, lastTimestamp }.
    recentSessions: guarded((sinceSeconds) => withOpen(path.join("session", "session.db"), (db) => (
      [...db.rows("SessionTable")].filter((row) => Number(row.last_timestamp) >= sinceSeconds)
        .map((row) => ({ username: row.username, unread: Number(row.unread_count), lastTimestamp: Number(row.last_timestamp) }))
    ))),
    // Missing, ambiguous or unsupported records give no evidence of a friendship change.
    contactFriendState: guarded(({ wechatAccountId, wechatId, wxid } = {}) => {
      const alias = String(wechatId || "").trim().toLowerCase();
      const account = String(wechatAccountId || "");
      const username = String(wxid || "");
      if (!alias || !account || !username || account !== path.basename(accountDir) || master()?.account !== account) return null;
      return withOpen(path.join("contact", "contact.db"), (db) => {
        const matches = [...db.rows("contact")].filter(row => String(row.alias || "").toLowerCase() === alias);
        if (matches.length !== 1 || matches[0].username !== username) return null;
        const row = matches[0];
        if (row.verify_flag !== 0 || row.chat_room_type !== 0 || /@|^gh_/iu.test(username)) return null;
        if (row.local_type === 1 && row.delete_flag === 0) return "friend";
        if (row.local_type === 3 && row.delete_flag === 0) return "not_friend";
        return null;
      }, true);
    }),
    messagesForUsers: guarded(messagesForUsers),
    messagesWith: guarded(messagesWith),
    // Messages the logged-in account sent in this one-to-one chat since a moment (seconds); in a
    // private chat every message not from the contact is ours.
    sentTo: guarded((username, sinceSeconds) => {
      const rows = messagesWith(username, sinceSeconds);
      return rows && rows.filter((row) => row.sender && row.sender !== username);
    }),
    // true: WeChat recorded this text (or an image) to the contact; false: it did not; null: unknown.
    confirmSent: guarded((username, sinceSeconds, { kind = "text", text = "", imageNumber = 1, wechatAccountId } = {}) => {
      if (wechatAccountId && path.basename(accountDir) !== wechatAccountId) return null;
      const rows = messagesWith(username, sinceSeconds);
      if (!rows) return null;
      const outgoing = (row) => row.sender && row.sender !== username;
      if (kind === "image") {
        // The timeline only identifies an image, not its hash. An earlier
        // successful image in the same sequence cannot also prove this one.
        return Number.isSafeInteger(imageNumber) && imageNumber > 0
          && rows.filter(row => outgoing(row) && row.localType === 3).length >= imageNumber;
      }
      const squash = (value) => String(value || "").replace(/\s+/gu, "");
      const wanted = squash(text);
      return Boolean(wanted) && rows.some(row => outgoing(row) && row.localType === 1 && squash(row.content) === wanted);
    }),
    // The logged-in account's own Moments posts since a moment (seconds): { tid, createTime, text }.
    myMoments: guarded((sinceSeconds = 0) => withOpen(path.join("sns", "sns.db"), (db) => (
      [...db.rows("SnsTimeLine")].filter((row) => row.user_name === selfUsername).map((row) => {
        const xml = String(row.content || "");
        return { tid: String(row.tid), createTime: Number(/<createTime>(\d+)<\/createTime>/u.exec(xml)?.[1] || 0),
          text: unescapeXml(/<contentDesc>([\s\S]*?)<\/contentDesc>/u.exec(xml)?.[1]) };
      }).filter((post) => post.createTime >= sinceSeconds)
    ))),
    // true: WeChat recorded our like ("like") or this exact comment ("comment") on someone's
    // post since then; false: not (yet); null: unknown. Each post's XML keeps its likes
    // (type 1) and comments (type 2) as <user_comment> entries with our username.
    momentInteraction: guarded((kind, sinceSeconds, { text = "" } = {}) => {
      const type = kind === "like" ? "1" : kind === "comment" ? "2" : "";
      const wanted = String(text || "").replace(/\s+/gu, "");
      if (!type || !selfUsername || (type === "2" && !wanted)) return null;
      return withOpen(path.join("sns", "sns.db"), (db) => {
        const own = `<username>${selfUsername}</username>`;
        const field = (entry, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(entry)?.[1] ?? "";
        for (const row of db.rows("SnsTimeLine")) {
          const xml = String(row.content || "");
          if (!xml.includes(own)) continue;
          for (const [, entry] of xml.matchAll(/<user_comment>([\s\S]*?)<\/user_comment>/gu)) {
            if (!entry.includes(own) || field(entry, "type") !== type || field(entry, "b_deleted") === "1") continue;
            if (Number(field(entry, "create_time")) < sinceSeconds) continue;
            if (type === "1" || unescapeXml(field(entry, "content")).replace(/\s+/gu, "") === wanted) return true;
          }
        }
        return false;
      });
    }),
    // true: a post of ours since then starts like this text; false: none does; null: unknown.
    postedMoment: guarded((text, sinceSeconds) => {
      const head = String(text || "").replace(/\s+/gu, "").slice(0, 30);
      if (!head || !selfUsername) return null;
      return withOpen(path.join("sns", "sns.db"), (db) => (
        [...db.rows("SnsTimeLine")].some((row) => {
          if (row.user_name !== selfUsername) return false;
          const xml = String(row.content || "");
          return Number(/<createTime>(\d+)<\/createTime>/u.exec(xml)?.[1] || 0) >= sinceSeconds
            && unescapeXml(/<contentDesc>([\s\S]*?)<\/contentDesc>/u.exec(xml)?.[1]).replace(/\s+/gu, "").startsWith(head);
        })
      ));
    }),
    // Single-decrypt snapshot of our Moments posts (likes/comments received) and our interactions on others' posts.
    momentsSnapshot: guarded((sinceSeconds = 0) => withOpen(path.join("sns", "sns.db"), (db) => {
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
    })),
    // Bounded read-only index of recent SnsTimeLine posts with self-authorship,
    // clean post text, and whether we already liked or commented.
    momentsTimelinePosts: guarded(({ limit = 100 } = {}) => withOpen(path.join("sns", "sns.db"), (db) => {
      const maxRows = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
      const field = (entry, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(entry)?.[1] ?? "";
      // Timeline order is not guaranteed. Bound retained XML and parse comments only
      // for the newest rows; a large account can have years of older interactions.
      const recent = [];
      const newestFirst = (a, b) => b.createTime - a.createTime;
      let cutoff = -1;
      for (const row of db.rows("SnsTimeLine")) {
        const xml = String(row.content || "");
        const createTime = Number(/<createTime>(\d+)<\/createTime>/u.exec(xml)?.[1] || 0);
        if (createTime <= cutoff) continue;
        recent.push({ tid: String(row.tid || ""), authorUsername: String(row.user_name || ""), xml, createTime });
        if (recent.length >= 2 * maxRows) {
          recent.sort(newestFirst);
          recent.length = maxRows;
          cutoff = recent[maxRows - 1].createTime;
        }
      }
      return recent.sort(newestFirst).slice(0, maxRows).map(({ tid, authorUsername, xml, createTime }) => {
        const contentDesc = unescapeXml(/<contentDesc>([\s\S]*?)<\/contentDesc>/u.exec(xml)?.[1]).trim();
        const finderDesc = unescapeXml(/<finderFeed>[\s\S]*?<desc>([\s\S]*?)<\/desc>/u.exec(xml)?.[1]).trim();
        const cardTitle = unescapeXml(/<ContentObject>[\s\S]*?<title>([\s\S]*?)<\/title>/u.exec(xml)?.[1]).trim();
        const finderNickname = unescapeXml(/<finderFeed>[\s\S]*?<nickname>([\s\S]*?)<\/nickname>/u.exec(xml)?.[1]).trim();
        const textSegments = [];
        for (const segment of [contentDesc, finderDesc, cardTitle]) {
          if (!segment) continue;
          if (textSegments.some((existing) => existing.includes(segment))) continue;
          textSegments.push(segment);
        }
        const text = textSegments.join("\n");
        const myLikes = [];
        const myCommentTexts = [];
        if (selfUsername) {
          for (const [, entry] of xml.matchAll(/<user_comment>([\s\S]*?)<\/user_comment>/gu)) {
            if (field(entry, "b_deleted") === "1") continue;
            if (String(field(entry, "username") || "").trim() !== selfUsername) continue;
            const type = String(field(entry, "type") || "").trim();
            if (type === "1") myLikes.push(true);
            else if (type === "2") {
              const content = unescapeXml(field(entry, "content"));
              if (content) myCommentTexts.push(content);
            }
          }
        }
        return {
          tid,
          authorUsername,
          createTime,
          text,
          ...(finderNickname ? { finderNickname } : {}),
          isOwn: Boolean(selfUsername && authorUsername === selfUsername),
          myLiked: myLikes.length > 0,
          myCommented: myCommentTexts.length > 0,
          myCommentTexts
        };
      });
    }))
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

module.exports = { createWechatDb, decryptDatabase, openLazyDatabase, loadMasterKey, receiptsForDataRoot, selfUsernameOf, DB_KEY_FILE };
