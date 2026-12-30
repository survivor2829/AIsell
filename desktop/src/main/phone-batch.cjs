// 手机矩阵 batch actions: one action on every chosen phone, a few phones at a time, each phone's
// result kept on its own. One batch runs at a time; stopping it lets the running phones finish and
// starts no more. Everything here goes through adb, so it works whether or not a screen is open.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runAdb } = require("./phone-stream.cjs");

const CONCURRENCY = 6;
const MEDIA_DIR = "/sdcard/DCIM/Xiaoxi";
const MOBILE_PKG = "com.xiaoxi.mobile";
const MOBILE_FILES_DIR = `/sdcard/Android/data/${MOBILE_PKG}/files`;
const MOBILE_INBOX_DIR = `${MOBILE_FILES_DIR}/inbox`;
// Android key codes for the batch buttons.
const KEYS = { home: 3, back: 4, volume_up: 24, volume_down: 25, wake: 224, sleep: 223 };
const KEY_LABEL = { home: "回到桌面", back: "返回", volume_up: "音量加", volume_down: "音量减", wake: "亮屏", sleep: "息屏" };
const MEDIA_EXT = /\.(mp4|mov|m4v|3gp|webm|jpg|jpeg|png|gif|webp|heic)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|webm)$/i;
const PUBLISH_PLATFORMS = { douyin: "抖音", kuaishou: "快手", shipinhao: "视频号", xhs: "小红书" };
const PATROL_PLATFORMS = { douyin: "抖音", kuaishou: "快手", xhs: "小红书" };
const HOOK_PRESETS = new Set(["quote_sheet", "trial_video", "pitfall_list"]);
const PACKAGE = /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/;
// Huawei / Honor and some others ask on the phone before an app from a computer goes in; the batch
// waits for the user instead of tapping the phone's safety prompt itself (2026-10-30).
const INSTALL_PROMPT = /packageinstaller/i;
const INSTALL_WAIT_MS = 10 * 60 * 1000;
const NEEDS_TAP = "手机上弹了安装确认，请按手机上的提示点「继续」「继续安装」（可在大画面打开同步操作一起点）。想以后不再弹：手机「开发人员选项」里关掉「监控 ADB 安装应用」";

const stamp = (date) => `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}-${String(date.getHours()).padStart(2, "0")}${String(date.getMinutes()).padStart(2, "0")}${String(date.getSeconds()).padStart(2, "0")}`;
const safeName = (name) => String(name || "").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40) || "phone";
const splitList = (raw, maxItems = 50, maxLen = 60) => [...new Set(
  String(raw || "")
    .split(/[\r\n,，;；]+/)
    .map((item) => item.trim().slice(0, maxLen))
    .filter(Boolean)
)].slice(0, maxItems);
const cleanVideoTitle = (filePath) => path.basename(filePath, path.extname(filePath))
  .replace(/[_-]+(\d{1,3}|[0-9a-f]{6,12})$/i, "")
  .replace(/[_\s]+/g, " ")
  .trim()
  .slice(0, 80) || "实拍现场";
const failure = (message, code = "PHONE_BATCH_FAILED") => Object.assign(new Error(message), { code });

function createPhoneBatch({ adbPath, screenshotDir, paste = () => false, onState = () => {}, onFailure = () => {}, adb = (args, timeout, as) => runAdb(adbPath, args, timeout, as), now = () => new Date() }) {
  let current = null; // { id, kind, label, total, done, failed, results, running, stopping, startedAt, folder }
  let nextId = 1;

  const snapshot = () => current && { ...current, results: current.results.map((item) => ({ ...item })) };
  const emit = () => onState(snapshot());

  // What one phone does for each kind of batch.
  const steps = {
    async install(serial, { apk }, { note }) {
      let done = false;
      const watching = (async () => {
        while (!done) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          if (done) return;
          const focus = await adb(["-s", serial, "shell", "dumpsys", "window", "displays"], 10000).then((out) => (out.match(/mCurrentFocus=.*/) || [""])[0]).catch(() => "");
          if (!done) note(INSTALL_PROMPT.test(focus) ? NEEDS_TAP : "");
        }
      })();
      try {
        const out = await adb(["-s", serial, "install", "-r", "-g", apk], INSTALL_WAIT_MS);
        if (!/Success/.test(out)) throw failure(installReason(out));
      } catch (error) {
        if (error?.code === "ADB_TIMEOUT") throw failure("等了 10 分钟没装上：手机上的安装确认没人点");
        if (error?.code === "ADB_FAILED") throw failure(installReason(error.message));
        throw error;
      } finally { done = true; await watching; note(""); }
    },
    async media(serial, { files }) {
      for (const file of files) {
        const remote = `${MEDIA_DIR}/${path.basename(file)}`;
        await adb(["-s", serial, "push", file, remote], 600000);
        // The gallery shows the file at once only after the media scanner has seen it.
        await adb(["-s", serial, "shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", `file://${encodeURI(remote)}`]).catch(() => {});
      }
    },
    async open(serial, { pkg }) {
      const out = await adb(["-s", serial, "shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"], 20000).catch((error) => String(error.message));
      if (!/Events injected:\s*1/.test(out)) throw failure("这部手机上没装这个 App");
    },
    async key(serial, { key }) { await adb(["-s", serial, "shell", "input", "keyevent", String(KEYS[key])]); },
    // Text goes through the phone's open screen (clipboard and paste), which takes Chinese.
    async text(serial, { text }) { if (!paste(serial, text)) throw failure("这部手机的画面没连上，先在手机墙上看到它的画面"); },
    async reboot(serial) { await adb(["-s", serial, "reboot"], 20000); },
    async screenshot(serial, { folder, names }) {
      const png = await adb(["-s", serial, "exec-out", "screencap", "-p"], 20000, "buffer");
      if (!Buffer.isBuffer(png) || png.length < 100) throw failure("截图没拿到");
      fs.writeFileSync(path.join(folder, `${names[serial] || safeName(serial)}.png`), png);
    },
    // 一机一片 + 临时填 1~N 个 POI 定位词轮流分给勾选的真手机，通过独立流量卡 IP 带定位发布。
    async dispatch_video(serial, { files, platform, locations, title, topic }, { index = 0 }) {
      const pkgOut = await adb(["-s", serial, "shell", "pm", "path", MOBILE_PKG], 10000);
      if (!/package:/i.test(String(pkgOut || ""))) throw failure("这部手机还没装小玺手机端 App", "PHONE_APP_MISSING");
      const file = files[index % files.length];
      // Shift POI cycle by video-wrap round so non-coprime counts (e.g. 2 videos x 2 POIs) still diversify combinations.
      const round = Math.floor(index / files.length);
      const location = locations.length ? locations[(index + round) % locations.length] : "";
      const ext = (path.extname(file) || ".mp4").toLowerCase();
      const remoteVideoName = `dispatch_${index + 1}_${Date.now()}${ext}`;
      const remoteVideoPath = `${MOBILE_INBOX_DIR}/${remoteVideoName}`;
      await adb(["-s", serial, "shell", `mkdir -p ${MOBILE_INBOX_DIR}; find ${MOBILE_INBOX_DIR} -maxdepth 1 -name 'dispatch_*' -mtime +1 -delete 2>/dev/null; rm -f ${MOBILE_INBOX_DIR}/dispatch_${index + 1}_* 2>/dev/null; true`], 10000);
      await adb(["-s", serial, "push", file, remoteVideoPath], 600000);
      const jobPayload = {
        schemaVersion: 1,
        createdAt: now().toISOString(),
        platform,
        file: remoteVideoName,
        title: title || cleanVideoTitle(file),
        topic,
        location
      };
      const tmpLocal = path.join(os.tmpdir(), `xiaoxi-dispatch-${process.pid}-${index}-${Date.now()}.json`);
      try {
        fs.writeFileSync(tmpLocal, JSON.stringify(jobPayload), "utf8");
        const remoteTmp = `${MOBILE_INBOX_DIR}/pending_publish.${index}.json.tmp`;
        await adb(["-s", serial, "push", tmpLocal, remoteTmp], 15000);
        await adb(["-s", serial, "shell", `mv ${remoteTmp} ${MOBILE_INBOX_DIR}/pending_publish.json`], 10000);
      } finally {
        try { fs.rmSync(tmpLocal, { force: true }); } catch {}
      }
      await adb(["-s", serial, "shell", "input", "keyevent", "224"], 8000).catch(() => {});
      await adb(["-s", serial, "shell", "wm", "dismiss-keyguard"], 8000).catch(() => {});
      const startOut = await adb(["-s", serial, "shell", "am", "start", "-n", `${MOBILE_PKG}/.MainActivity`, "--es", "autoAction", "publish_inbox"], 15000);
      if (/Error:|Exception|does not exist/i.test(String(startOut || ""))) throw failure("拉起手机端 App 失败，请检查手机端版本", "PHONE_LAUNCH_FAILED");
      const bcOut = await adb(["-s", serial, "shell", "am", "broadcast", "-n", `${MOBILE_PKG}/.ScheduleReceiver`, "-a", `${MOBILE_PKG}.DISPATCH_PUBLISH`], 10000);
      if (/Error:|SecurityException/i.test(String(bcOut || ""))) throw failure("下发发布指令被系统拦截，请升级手机端 App", "PHONE_BROADCAST_FAILED");
    },
    // 盯死同行大号新片抢前排专业评（白名单雷达）：把同行账号自动分片/下发到各手机并启动巡逻。
    async dispatch_patrol(serial, { accounts, platform, hookPreset, splitAcrossPhones }, { index = 0, total = 1 }) {
      const pkgOut = await adb(["-s", serial, "shell", "pm", "path", MOBILE_PKG], 10000);
      if (!/package:/i.test(String(pkgOut || ""))) throw failure("这部手机还没装小玺手机端 App", "PHONE_APP_MISSING");
      const assigned = splitAcrossPhones && total > 1 && accounts.length > 1
        ? accounts.filter((_, idx) => idx % total === index)
        : accounts;
      const effectiveAccounts = assigned.length ? assigned : [accounts[index % accounts.length]];
      const patrolPayload = {
        schemaVersion: 1,
        updatedAt: now().toISOString(),
        mode: "WHITELIST",
        platform,
        accounts: effectiveAccounts,
        hookPreset,
        startNow: true
      };
      await adb(["-s", serial, "shell", "mkdir", "-p", MOBILE_FILES_DIR], 10000);
      const tmpLocal = path.join(os.tmpdir(), `xiaoxi-patrol-${process.pid}-${index}-${Date.now()}.json`);
      try {
        fs.writeFileSync(tmpLocal, JSON.stringify(patrolPayload), "utf8");
        const remoteTmp = `${MOBILE_FILES_DIR}/patrol_config.${index}.json.tmp`;
        await adb(["-s", serial, "push", tmpLocal, remoteTmp], 15000);
        await adb(["-s", serial, "shell", `mv ${remoteTmp} ${MOBILE_FILES_DIR}/patrol_config.json`], 10000);
      } finally {
        try { fs.rmSync(tmpLocal, { force: true }); } catch {}
      }
      await adb(["-s", serial, "shell", "input", "keyevent", "224"], 8000).catch(() => {});
      await adb(["-s", serial, "shell", "wm", "dismiss-keyguard"], 8000).catch(() => {});
      const startOut = await adb(["-s", serial, "shell", "am", "start", "-n", `${MOBILE_PKG}/.MainActivity`, "--es", "autoAction", "start_patrol"], 15000);
      if (/Error:|Exception|does not exist/i.test(String(startOut || ""))) throw failure("拉起手机端 App 失败，请检查手机端版本", "PHONE_LAUNCH_FAILED");
      const bcOut = await adb(["-s", serial, "shell", "am", "broadcast", "-n", `${MOBILE_PKG}/.ScheduleReceiver`, "-a", `${MOBILE_PKG}.CONFIGURE_PATROL`], 10000);
      if (/Error:|SecurityException/i.test(String(bcOut || ""))) throw failure("下发巡逻指令被系统拦截，请升级手机端 App", "PHONE_BROADCAST_FAILED");
    }
  };

  function plan(kind, options = {}) {
    if (kind === "install") {
      const apk = String(options.apk || "");
      if (!/\.apk$/i.test(apk) || !fs.existsSync(apk)) throw failure("请选一个 .apk 安装包。", "PHONE_BATCH_INPUT");
      return { label: `安装 ${path.basename(apk)}`, options: { apk } };
    }
    if (kind === "media") {
      const files = (Array.isArray(options.files) ? options.files : []).map(String).filter((file) => MEDIA_EXT.test(file) && fs.existsSync(file)).slice(0, 50);
      if (!files.length) throw failure("请选要传的视频或图片。", "PHONE_BATCH_INPUT");
      return { label: files.length === 1 ? `传 ${path.basename(files[0])} 到相册` : `传 ${files.length} 个文件到相册`, options: { files } };
    }
    if (kind === "open") {
      const pkg = String(options.pkg || "").trim();
      if (!PACKAGE.test(pkg)) throw failure("App 的包名不对。", "PHONE_BATCH_INPUT");
      return { label: `打开 ${String(options.appName || pkg).slice(0, 20)}`, options: { pkg } };
    }
    if (kind === "key") {
      if (!KEYS[options.key]) throw failure("不认识这个按键。", "PHONE_BATCH_INPUT");
      return { label: KEY_LABEL[options.key], options: { key: options.key } };
    }
    if (kind === "text") {
      const text = String(options.text || "").slice(0, 2000);
      if (!text.trim()) throw failure("先写要发的文字。", "PHONE_BATCH_INPUT");
      return { label: `发文字「${text.length > 12 ? `${text.slice(0, 12)}…` : text}」`, options: { text } };
    }
    if (kind === "reboot") return { label: "重启手机", options: {} };
    if (kind === "screenshot") {
      if (!screenshotDir) throw failure("没有保存截图的位置。", "PHONE_BATCH_INPUT");
      const folder = path.join(screenshotDir, stamp(now()));
      const names = {};
      for (const [serial, name] of Object.entries(options.names || {})) names[serial] = safeName(name);
      return { label: "截图", options: { folder, names }, folder };
    }
    if (kind === "dispatch_video") {
      const files = (Array.isArray(options.files) ? options.files : []).map(String).filter((file) => VIDEO_EXT.test(file) && fs.existsSync(file)).slice(0, 50);
      if (!files.length) throw failure("请先选择要派发给手机的视频文件。", "PHONE_BATCH_INPUT");
      const platform = String(options.platform || "douyin").trim().toLowerCase();
      if (!PUBLISH_PLATFORMS[platform]) throw failure("请选择要发布的平台。", "PHONE_BATCH_INPUT");
      const locations = splitList(options.locations, 50, 40);
      const title = String(options.title || "").trim().slice(0, 100);
      const topic = String(options.topic || "").trim().slice(0, 100);
      const poiText = locations.length ? ` · 轮流挂 ${locations.length} 个定位` : " · 一机一片";
      return {
        label: `派发 ${files.length} 条视频去${PUBLISH_PLATFORMS[platform]}${poiText}`,
        options: { files, platform, locations, title, topic }
      };
    }
    if (kind === "dispatch_patrol") {
      const accounts = splitList(options.accounts, 60, 40).map((item) => item.replace(/^@+/, "").trim()).filter(Boolean);
      if (!accounts.length) throw failure("请填写至少 1 个要盯紧的同行大号名称。", "PHONE_BATCH_INPUT");
      const platform = String(options.platform || "douyin").trim().toLowerCase();
      if (!PATROL_PLATFORMS[platform]) throw failure("请选择要巡逻的平台。", "PHONE_BATCH_INPUT");
      const hookPreset = HOOK_PRESETS.has(String(options.hookPreset || "")) ? String(options.hookPreset) : "quote_sheet";
      const splitAcrossPhones = options.splitAcrossPhones !== false;
      return {
        label: `下发${PATROL_PLATFORMS[platform]}同行新片首评巡逻（${accounts.length} 个目标号）`,
        options: { accounts, platform, hookPreset, splitAcrossPhones }
      };
    }
    throw failure("不认识这个批量操作。", "PHONE_BATCH_INPUT");
  }

  async function run(entry, serial, index, options) {
    const result = entry.results.find((item) => item.serial === serial);
    result.status = "running"; emit();
    // note: what the user has to do on this phone right now ("" clears it).
    const note = (text) => { if (result.hint !== text) { result.hint = text; entry.waitingUser = entry.results.filter((item) => item.hint).length; emit(); } };
    try { await steps[entry.kind](serial, options, { note, index, total: entry.total }); result.status = "done"; }
    catch (error) {
      result.status = "failed"; result.error = /^PHONE_/.test(String(error.code || "")) ? error.message : adbReason(error); entry.failed += 1;
      // Codes only (no phone serials or text) for the failure report (user 2026-11-25: no silent failures).
      try { onFailure({ kind: entry.kind, code: /^[A-Z_]+$/.test(String(error.code || "")) ? error.code : "PHONE_ADB_FAILED" }); } catch { /* Diagnostics never change the batch. */ }
    }
    entry.done += 1; emit();
  }

  return {
    // Starts a batch on these phones; refused while another one runs.
    start({ kind, serials = [], options = {} } = {}) {
      if (current?.running) throw failure("上一个批量操作还没做完，等它做完或先停下。", "PHONE_BATCH_BUSY");
      const targets = [...new Set(serials.map(String))].filter(Boolean).slice(0, 80);
      if (!targets.length) throw failure("先勾选要操作的手机。", "PHONE_BATCH_INPUT");
      if (!steps[kind]) throw failure("不认识这个批量操作。", "PHONE_BATCH_INPUT");
      const planned = plan(kind, options);
      if (planned.folder) fs.mkdirSync(planned.folder, { recursive: true });
      const entry = current = { id: nextId++, kind, label: planned.label, total: targets.length, done: 0, failed: 0, running: true, stopping: false,
        folder: planned.folder || "", waitingUser: 0, results: targets.map((serial) => ({ serial, status: "waiting", error: "", hint: "" })) };
      emit();
      const queue = targets.map((serial, index) => ({ serial, index }));
      const worker = async () => {
        while (queue.length && !entry.stopping) {
          const item = queue.shift();
          await run(entry, item.serial, item.index, planned.options);
        }
      };
      const finished = Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker)).then(() => {
        for (const item of entry.results) if (item.status === "waiting") item.status = "skipped";
        entry.running = false; emit();
        return snapshot();
      });
      return { batch: snapshot(), finished };
    },
    stop() { if (current?.running) { current.stopping = true; emit(); } return snapshot(); },
    status: snapshot
  };
}

// adb's own words, turned into something the user can act on.
function installReason(out) {
  if (/INSUFFICIENT_STORAGE/.test(out)) return "手机空间不够";
  if (/VERSION_DOWNGRADE/.test(out)) return "手机上已有更新的版本";
  if (/UPDATE_INCOMPATIBLE|SIGNATURES/.test(out)) return "手机上已有同名 App，签名不同，先卸载旧的";
  if (/USER_RESTRICTED|ABORTED/.test(out)) return "手机拦下了安装，请在手机上点允许，或在设置里打开「USB 安装」";
  if (/NO_CERTIFICATES|INVALID_APK|PARSE/.test(out)) return "安装包坏了或不完整";
  return "没装上";
}
function adbReason(error) {
  const text = String(error?.message || "");
  if (error?.code === "ADB_TIMEOUT") return "手机太久没回应";
  if (/not found|offline|unauthorized|no devices/i.test(text)) return "手机没连上";
  if (/No space|ENOSPC/i.test(text)) return "手机空间不够";
  return "没做成";
}

module.exports = { createPhoneBatch, KEYS, MEDIA_DIR, installReason };
