"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const { createWechatDb } = require("../../rpa/wechat_db/wechat-db.cjs");
const { createWechatDbWorkerClient } = require("./wechat-db-worker-client.cjs");
const { createTouchReportService } = require("./touch-report.cjs");
const { startEventLoopWatchdog } = require("./event-loop-watchdog.cjs");

const PAGE = 4096;
const RESERVE = 80;
const USABLE = PAGE - RESERVE;

function varint(value) {
  let number = BigInt(value);
  const bytes = [Number(number & 0x7fn)];
  number >>= 7n;
  while (number > 0n) {
    bytes.unshift(Number(number & 0x7fn) | 0x80);
    number >>= 7n;
  }
  return Buffer.from(bytes);
}

function record(values) {
  const types = [];
  const bodies = [];
  for (const value of values) {
    if (value === null) {
      types.push(0);
      continue;
    }
    if (typeof value === "number") {
      const body = Buffer.alloc(4);
      body.writeInt32BE(value);
      types.push(4);
      bodies.push(body);
      continue;
    }
    const body = Buffer.from(String(value), "utf8");
    types.push(13 + body.length * 2);
    bodies.push(body);
  }
  const typeBytes = Buffer.concat(types.map(varint));
  let headerSize = typeBytes.length + 1;
  if (varint(headerSize).length > 1) headerSize += 1;
  return Buffer.concat([varint(headerSize), typeBytes, ...bodies]);
}

function makeLeafPage(rows, startRowId, pageNumber) {
  const page = Buffer.alloc(PAGE);
  const base = pageNumber === 1 ? 100 : 0;
  let top = USABLE;
  const pointers = [];
  rows.forEach((values, index) => {
    const payload = record(values);
    const cell = Buffer.concat([varint(payload.length), varint(startRowId + index), payload]);
    top -= cell.length;
    if (top < base + 8 + (index + 1) * 2) {
      throw new Error(`Leaf page ${pageNumber} overflowed`);
    }
    cell.copy(page, top);
    pointers.push(top);
  });
  page[base] = 0x0d;
  page.writeUInt16BE(rows.length, base + 3);
  page.writeUInt16BE(top, base + 5);
  pointers.forEach((ptr, idx) => page.writeUInt16BE(ptr, base + 8 + idx * 2));
  return page;
}

function makeInteriorPage(entries, rightChildPage, pageNumber) {
  const page = Buffer.alloc(PAGE);
  const base = pageNumber === 1 ? 100 : 0;
  let top = USABLE;
  const pointers = [];
  for (const entry of entries) {
    const cell = Buffer.concat([Buffer.alloc(4), varint(entry.maxRowId)]);
    cell.writeUInt32BE(entry.leafPageNum, 0);
    top -= cell.length;
    if (top < base + 12 + (pointers.length + 1) * 2) {
      throw new Error(`Interior page ${pageNumber} overflowed`);
    }
    cell.copy(page, top);
    pointers.push(top);
  }
  page[base] = 0x05;
  page.writeUInt16BE(pointers.length, base + 3);
  page.writeUInt16BE(top, base + 5);
  page.writeUInt32BE(rightChildPage, base + 8);
  pointers.forEach((ptr, idx) => page.writeUInt16BE(ptr, base + 12 + idx * 2));
  return page;
}

function packRowsIntoChunks(rows, baseOffset = 0) {
  const chunks = [];
  let current = [];
  let used = baseOffset + 12;
  for (let i = 0; i < rows.length; i += 1) {
    const est = record(rows[i]).length + 10;
    if (current.length > 0 && used + est > USABLE - 32) {
      chunks.push(current);
      current = [];
      used = 12;
    }
    current.push(rows[i]);
    used += est;
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current);
  return chunks;
}

function writeTableBtree(pages, rows) {
  const chunks = packRowsIntoChunks(rows);
  if (chunks.length === 1) {
    const rootPage = pages.length + 1;
    pages.push(makeLeafPage(chunks[0], 1, rootPage));
    return rootPage;
  }
  const interiorEntries = [];
  let rowId = 1;
  for (const chunk of chunks) {
    const leafPageNum = pages.length + 1;
    pages.push(makeLeafPage(chunk, rowId, leafPageNum));
    rowId += chunk.length;
    interiorEntries.push({ leafPageNum, maxRowId: rowId - 1 });
  }
  const rootPage = pages.length + 1;
  const lastLeaf = interiorEntries.pop().leafPageNum;
  pages.push(makeInteriorPage(interiorEntries, lastLeaf, rootPage));
  return rootPage;
}

/**
 * Builds a multi-level SQLite database (interior root page 1 + multiple master/data leaves)
 * so thousands of tables and rows fit cleanly in a realistic >= 8 MiB SQLite image.
 */
function buildLargePlainDb(tables, minPages = 2100) {
  const masterSampleRows = tables.map((t) => ["table", t.name, t.name, 999999, t.sql]);
  const masterChunks = packRowsIntoChunks(masterSampleRows, 100);
  const masterTableChunks = [];
  let offset = 0;
  for (const chunk of masterChunks) {
    masterTableChunks.push(tables.slice(offset, offset + chunk.length));
    offset += chunk.length;
  }

  const pages = [Buffer.alloc(PAGE)];
  const masterLeafNumbers = [];
  for (let i = 0; i < masterTableChunks.length; i += 1) {
    masterLeafNumbers.push(pages.length + 1);
    pages.push(Buffer.alloc(PAGE));
  }

  let masterRowId = 1;
  const masterInteriorEntries = [];
  const tableRootPages = new Map();
  let singleMasterRows = null;
  for (let c = 0; c < masterTableChunks.length; c += 1) {
    const chunk = masterTableChunks[c];
    const leafStartRowId = masterRowId;
    const masterRows = [];
    for (const table of chunk) {
      const rootPage = writeTableBtree(pages, table.rows);
      tableRootPages.set(table.name, rootPage);
      masterRows.push(["table", table.name, table.name, rootPage, table.sql]);
      masterRowId += 1;
    }
    if (masterTableChunks.length === 1) {
      singleMasterRows = masterRows;
    } else {
      const leafPageNum = masterLeafNumbers[c];
      pages[leafPageNum - 1] = makeLeafPage(masterRows, leafStartRowId, leafPageNum);
      masterInteriorEntries.push({ leafPageNum, maxRowId: masterRowId - 1 });
    }
  }

  while (pages.length < minPages) {
    pages.push(Buffer.alloc(PAGE));
  }

  let root;
  if (singleMasterRows) {
    root = makeLeafPage(singleMasterRows, 1, 1);
  } else {
    const rightChild = masterInteriorEntries.pop().leafPageNum;
    root = makeInteriorPage(masterInteriorEntries, rightChild, 1);
  }
  Buffer.from("SQLite format 3\0", "binary").copy(root, 0);
  root.writeUInt16BE(PAGE, 16);
  root[18] = 1; root[19] = 1; root[20] = RESERVE; root[21] = 64; root[22] = 32; root[23] = 12;
  root.writeUInt32BE(pages.length, 28);
  root.writeUInt32BE(4, 44);
  root.writeUInt32BE(1, 56);
  pages[0] = root;
  return { pages, tableRootPages };
}

function encryptPages(pages, masterHex, salt) {
  const key = crypto.pbkdf2Sync(Buffer.from(masterHex, "hex"), salt, 256000, 32, "sha512");
  const macKey = crypto.pbkdf2Sync(key, Buffer.from([...salt].map((byte) => byte ^ 0x3a)), 2, 32, "sha512");
  const encryptPage = (plain, number) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
    cipher.setAutoPadding(false);
    const body = Buffer.concat([cipher.update(plain.subarray(number === 1 ? 16 : 0, USABLE)), cipher.final()]);
    const pageNumber = Buffer.alloc(4);
    pageNumber.writeUInt32LE(number);
    const mac = crypto.createHmac("sha512", macKey).update(body).update(iv).update(pageNumber).digest();
    return Buffer.concat([number === 1 ? salt : Buffer.alloc(0), body, iv, mac]);
  };
  return { file: Buffer.concat(pages.map((page, index) => encryptPage(page, index + 1))), encryptPage };
}

function walFile(salt1, salt2, frames) {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0x377f0682, 0); header.writeUInt32BE(3007000, 4); header.writeUInt32BE(PAGE, 8);
  header.writeUInt32BE(1, 12); header.writeUInt32BE(salt1, 16); header.writeUInt32BE(salt2, 20);
  return Buffer.concat([header, ...frames.map(({ pageNumber, commit, salts, page }) => {
    const frame = Buffer.alloc(24);
    frame.writeUInt32BE(pageNumber, 0); frame.writeUInt32BE(commit, 4);
    frame.writeUInt32BE(salts[0], 8); frame.writeUInt32BE(salts[1], 12);
    return Buffer.concat([frame, page]);
  })]);
}

function runStaticGuardrails() {
  const touchReportSrc = fs.readFileSync(path.join(__dirname, "touch-report.cjs"), "utf8");
  const moduleReportsSrc = fs.readFileSync(path.join(__dirname, "module-reports.cjs"), "utf8");
  const mainSrc = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(__dirname, "../renderer/WechatWorkflow.tsx"), "utf8");

  assert.equal(/\.messagesWith\s*\(/.test(touchReportSrc), false, "touch-report.cjs must not call .messagesWith() per contact");
  assert.equal(/\.messagesWith\s*\(/.test(moduleReportsSrc), false, "module-reports.cjs must not call .messagesWith() per contact");
  assert.match(mainSrc, /createWechatDbWorkerClient/, "main.cjs must offload report DB scans to worker client");
  assert.match(mainSrc, /startEventLoopWatchdog/, "main.cjs must wire event-loop lag watchdog");
  assert.match(rendererSrc, /touchReportStructureKey/, "WechatWorkflow.tsx must key auto report scans on structure, not progress ticks");
  assert.equal(/getTouchReport[\s\S]{0,600}touchSignature\s*\]/u.test(rendererSrc), false, "getTouchReport effect must not depend on touchSignature");
}

async function main() {
  runStaticGuardrails();

  // Verify watchdog lifecycle, listener cleanup, and sleep/maxLagMs filtering.
  const { EventEmitter } = require("node:events");
  const watchdogEvents = [];
  const fakePower = new EventEmitter();
  const watchdog = startEventLoopWatchdog({
    logger: { event: (...args) => watchdogEvents.push(args) },
    powerMonitor: fakePower,
    intervalMs: 100,
    warnLagMs: 100,
    errorLagMs: 200,
    maxLagMs: 1500
  });
  assert.equal(fakePower.listenerCount("suspend"), 1);
  assert.equal(fakePower.listenerCount("resume"), 1);
  fakePower.emit("resume");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 260);
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.equal(watchdogEvents.length, 0, "watchdog must ignore lag immediately after resume");
  watchdog.stop();
  assert.equal(fakePower.listenerCount("suspend"), 0);
  assert.equal(fakePower.listenerCount("resume"), 0);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-db-perf-"));
  try {
    const self = "wxid_self_owner";
    const contactCount = 1500;
    const replyCount = 180;
    const baseSec = 1_765_000_000;
    const masterHex = crypto.randomBytes(32).toString("hex");
    const accountName = "account_perf";
    const accountDir = path.join(root, accountName);
    const storage = path.join(accountDir, "db_storage");
    const dataRoot = path.join(root, "data");
    const contactSyncDir = path.join(dataRoot, "contact_sync");
    const activeTouchDir = path.join(dataRoot, "active_touch");
    fs.mkdirSync(path.join(storage, "message"), { recursive: true });
    fs.mkdirSync(path.join(storage, "session"), { recursive: true });
    fs.mkdirSync(contactSyncDir, { recursive: true });
    fs.mkdirSync(activeTouchDir, { recursive: true });

    const senders = [self];
    const tables = [];
    const sessionRows = [];
    const sentResults = [];
    const requests = [];

    for (let i = 0; i < contactCount; i += 1) {
      senders.push(`wxid_perf_${i}`);
    }
    tables.push({
      name: "Name2Id",
      sql: "CREATE TABLE Name2Id(user_name TEXT, is_session INTEGER)",
      rows: senders.map((u, idx) => [u, idx === 0 ? 0 : 1])
    });

    const msgSql = (t) => `CREATE TABLE ${t}(local_id INTEGER PRIMARY KEY AUTOINCREMENT, local_type INTEGER, real_sender_id INTEGER, create_time INTEGER, status INTEGER, message_content TEXT)`;
    for (let i = 0; i < contactCount; i += 1) {
      const wxid = `wxid_perf_${i}`;
      const tbl = "Msg_" + crypto.createHash("md5").update(wxid).digest("hex");
      const sentAt = baseSec + i;
      const rows = [[null, 1, 1, sentAt, 2, "您好，机器人培训邀请了解"]];
      if (i > 0 && i < replyCount) {
        rows.push([null, 1, i + 2, sentAt + 120, 3, "多少钱一套？发份资料"]);
      }
      tables.push({ name: tbl, sql: msgSql(tbl), rows });
      sessionRows.push([wxid, 0, sentAt + 180, "会话摘要"]);
      requests.push({ username: wxid, sinceSeconds: sentAt });
      sentResults.push({
        id: `c-${i}`,
        status: "sent_verified",
        verified_at: new Date(sentAt * 1000).toISOString(),
        message: "您好，机器人培训邀请了解",
        contact: { id: `c-${i}`, name: `客户${i}`, wxid }
      });
    }

    const { pages: messagePages, tableRootPages } = buildLargePlainDb(tables, 2100);
    const { file: msgBytes, encryptPage } = encryptPages(messagePages, masterHex, crypto.randomBytes(16));
    const msgDbPath = path.join(storage, "message", "message_0.db");
    fs.writeFileSync(msgDbPath, msgBytes);
    const dbSizeMb = (msgBytes.length / (1024 * 1024)).toFixed(2);
    assert.ok(msgBytes.length >= 8 * 1024 * 1024, `Expected >= 8 MiB encrypted DB, got ${dbSizeMb} MiB`);

    // Add committed WAL update for wxid_perf_0 so WAL replay accuracy is proven inside batch scan.
    const walTargetTable = "Msg_" + crypto.createHash("md5").update("wxid_perf_0").digest("hex");
    const tempDb = createWechatDb({ accountDir, contactSyncDir, loadKey: () => ({ key: masterHex, account: self }) });
    const targetRootPage = tableRootPages.get(walTargetTable) || 0;
    assert.ok(targetRootPage > 1);
    const walPlainPage = makeLeafPage([
      [null, 1, 1, baseSec, 2, "您好，机器人培训邀请了解"],
      [null, 1, 2, baseSec + 90, 3, "WAL新增回复：发方案看看"]
    ], 1, targetRootPage);
    fs.writeFileSync(`${msgDbPath}-wal`, walFile(55, 9, [{
      pageNumber: targetRootPage,
      commit: messagePages.length,
      salts: [55, 9],
      page: encryptPage(walPlainPage, targetRootPage)
    }]));

    const { pages: sessionPages } = buildLargePlainDb([{
      name: "SessionTable",
      sql: "CREATE TABLE SessionTable(username TEXT, unread_count INTEGER, last_timestamp INTEGER, summary TEXT)",
      rows: sessionRows
    }], 16);
    fs.writeFileSync(path.join(storage, "session", "session.db"), encryptPages(sessionPages, masterHex, crypto.randomBytes(16)).file);

    // 1. Direct batch correctness + speed SLA (< 3000 ms across 1,500 active tables in >= 8 MiB DB)
    const batchStart = performance.now();
    const batchResult = tempDb.messagesForUsers(requests);
    const batchMs = Math.round(performance.now() - batchStart);
    assert.ok(batchResult && typeof batchResult === "object");
    assert.equal(batchResult["wxid_perf_0"].at(-1).content, "WAL新增回复：发方案看看");
    assert.deepEqual(batchResult["wxid_perf_1"], tempDb.messagesWith("wxid_perf_1", baseSec + 1));
    assert.equal(batchResult["wxid_perf_1"][1].sender, "wxid_perf_1");
    assert.ok(batchMs < 3000, `1,500-contact batch scan on ${dbSizeMb} MiB DB took ${batchMs}ms (limit: 3000ms)`);

    // 2. Worker Thread E2E + Zero Main-Thread Freeze SLA (max lag < 150ms)
    let workerMs = 0;
    let maxLagMs = 0;
    if (process.platform === "win32") {
      const { saveDbKey } = require("../../rpa/contact_sync/contact_sync_cli.cjs");
      assert.equal(saveDbKey(contactSyncDir, self, masterHex), true);
      fs.writeFileSync(path.join(contactSyncDir, "state.json"), JSON.stringify({ wechat_root: root, account_name: accountName }));

      const workerClient = createWechatDbWorkerClient({ rootDir: dataRoot, timeoutMs: 30_000 });
      try {
        // Out-of-order timeline, including a tie at the cutoff. Keep old comments in the worker.
        const timelineRows = Array.from({ length: 501 }, (_, i) => {
          const time = (i * 37) % 501;
          return [i + 1, accountName, `<createTime>${time}</createTime><contentDesc>post ${time}</contentDesc>`];
        });
        timelineRows.push([502, accountName, "<createTime>381</createTime><contentDesc>later tie</contentDesc>"]);
        const { pages } = buildLargePlainDb([{ name: "SnsTimeLine",
          sql: "CREATE TABLE SnsTimeLine(tid INTEGER, user_name TEXT, content TEXT)", rows: timelineRows }], 32);
        fs.mkdirSync(path.join(storage, "sns"), { recursive: true });
        fs.writeFileSync(path.join(storage, "sns", "sns.db"), encryptPages(pages, masterHex, crypto.randomBytes(16)).file);
        const recent = await workerClient.momentsTimelinePosts();
        assert.deepEqual(recent.map(row => row.text), Array.from({ length: 120 }, (_, i) => `post ${500 - i}`));
        assert.ok(recent.every(row => row.isOwn && !("authorUsername" in row) && !("myCommentTexts" in row)));
        assert.equal(await workerClient.confirmSent("wxid_perf_1", baseSec, { kind: "text", text: "您好，机器人培训邀请了解" }), true);
        assert.equal(await workerClient.confirmSent("wxid_perf_1", baseSec, { kind: "image" }), false);
        const taskState = {
          id: "task-1500",
          started_at: new Date(baseSec * 1000).toISOString(),
          completed_at: new Date((baseSec + contactCount) * 1000).toISOString(),
          results: sentResults
        };
        const reportService = createTouchReportService({
          activeTouchDir,
          getAccount: () => accountName,
          getTasks: () => [{ id: "task-1500", type: "touch", title: "1500人压测", accountName, startedAt: taskState.started_at }],
          readWorkflowTask: () => taskState,
          scanReceiptsAsync: (args) => workerClient.touchScan(args)
        });

        let lastProbe = performance.now();
        const probeIntervalMs = 20;
        const probeTimer = setInterval(() => {
          const now = performance.now();
          const lag = now - lastProbe - probeIntervalMs;
          if (lag > maxLagMs) maxLagMs = lag;
          lastProbe = now;
        }, probeIntervalMs);

        const workerStart = performance.now();
        const reportRes = await reportService.getReport({ taskId: "task-1500", refreshDb: true, runAi: false });
        workerMs = Math.round(performance.now() - workerStart);
        clearInterval(probeTimer);

        assert.equal(reportRes.ok, true);
        assert.equal(reportRes.report.dbAvailable, true);
        assert.equal(reportRes.report.sentCount, contactCount);
        assert.equal(reportRes.report.feedbackCount, replyCount, "must detect all 180 replies including WAL-updated contact 0");
        assert.equal(reportRes.report.inquiryCount, replyCount);
        assert.ok(workerMs < 15000, `Worker E2E scan took ${workerMs}ms (limit: 15000ms)`);
        assert.ok(maxLagMs < 150, `Main-thread max event-loop lag was ${Math.round(maxLagMs)}ms during DB scan (limit: 150ms)`);
      } finally {
        workerClient.dispose();
      }
    }

    console.log(
      `wechat-db-performance self-check passed (db=${dbSizeMb} MiB, 1500-user batch=${batchMs}ms, worker E2E=${workerMs}ms, main-thread max lag=${Math.round(maxLagMs)}ms)`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
