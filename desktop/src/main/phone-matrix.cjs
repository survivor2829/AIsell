// 手机矩阵 (user project of 2026-10-30): 30–50 Android phones on a USB hub, managed from this app.
// Part 1: find ADB, watch which phones are plugged in, read each phone's model, Android version,
// battery and screen, and keep the user's name, number, note and group for each phone on this
// computer. Everything goes through Google's ADB; nothing from other group-control products is used.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { writeJsonAtomic } = require("./atomic-file.cjs");

const POLL_MS = 3000;
const DETAIL_REFRESH_MS = 30000;
const LEADS_REFRESH_MS = 6000;
const DETAIL_CONCURRENCY = 6;
const MOBILE_PKG = "com.xiaoxi.mobile";
const MOBILE_FILES_DIR = `/sdcard/Android/data/${MOBILE_PKG}/files`;
const RUNTIME_SPLIT = "---XIAOXI_RUNTIME_SPLIT---";
const PLATFORM_PACKAGES = {
  douyin: "com.ss.android.ugc.aweme",
  kuaishou: "com.smile.gifmaker",
  xhs: "com.xingin.xhs",
  shipinhao: "com.tencent.mm",
  wechat: "com.tencent.mm"
};

// The scrcpy server and the ADB that ships with it (vendor/scrcpy, app/vendor/scrcpy once packaged).
const VENDOR_DIR = path.resolve(__dirname, "../../vendor/scrcpy");
// Where adb may be: the one shipped with the app first (one ADB version for every phone; two versions
// keep stopping each other's service), then one the user pointed to, the Android SDK, 来喜's folder.
function adbCandidates({ resourcesPath = process.resourcesPath || "", env = process.env } = {}) {
  return [
    env.XIAOXI_ADB_PATH,
    path.join(VENDOR_DIR, "adb.exe"),
    resourcesPath && path.join(resourcesPath, "platform-tools", "adb.exe"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", "adb.exe"),
    env.ANDROID_HOME && path.join(env.ANDROID_HOME, "platform-tools", "adb.exe"),
    "D:\\Laixi\\tools\\platform-tools\\adb.exe",
    "C:\\Laixi\\tools\\platform-tools\\adb.exe"
  ].filter(Boolean);
}

function findAdb(options = {}, exists = fs.existsSync) {
  return adbCandidates(options).find((candidate) => exists(candidate)) || "";
}

// `adb devices -l`: one line per phone, "<serial> <state> key:value ...".
function parseDevices(text) {
  const devices = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(device|unauthorized|offline|authorizing|no permissions|recovery|sideload|bootloader)\b(.*)$/);
    if (!match) continue;
    const fields = Object.fromEntries([...match[3].matchAll(/(\w+):(\S+)/g)].map((pair) => [pair[1], pair[2]]));
    devices.push({ serial: match[1], state: match[2], model: (fields.model || "").replace(/_/g, " "), transport: fields.transport_id || "", usb: fields.usb || "" });
  }
  return devices;
}

function parseBattery(text) {
  const level = String(text || "").match(/^\s*level:\s*(\d+)/m);
  const status = String(text || "").match(/^\s*status:\s*(\d+)/m);
  return { battery: level ? Math.max(0, Math.min(100, Number(level[1]))) : null, charging: status ? ["2", "5"].includes(status[1]) : null };
}

function parseSize(text) {
  const sizes = [...String(text || "").matchAll(/(Physical|Override) size:\s*(\d+)x(\d+)/g)].map((m) => ({ kind: m[1], width: Number(m[2]), height: Number(m[3]) }));
  const size = sizes.find((s) => s.kind === "Override") || sizes[0];
  return size ? { width: size.width, height: size.height } : null;
}

function parseJsonSafe(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function parsePhoneRuntime(text) {
  const [leadsPart = "", runPart = ""] = String(text || "").split(RUNTIME_SPLIT);
  const leadsDoc = parseJsonSafe(leadsPart);
  const runDoc = parseJsonSafe(runPart);
  const rawLeads = Array.isArray(leadsDoc?.leads) ? leadsDoc.leads : (Array.isArray(leadsDoc?.handoffQueue) ? leadsDoc.handoffQueue : []);
  const handoffLeads = rawLeads
    .filter((item) => item && typeof item === "object" && (item.needsHumanTakeover === true || item.stage === "DM_HANDOFF"))
    .slice(0, 10)
    .map((item) => ({
      id: String(item.id || `${item.platform || ""}|${item.name || ""}`).trim().slice(0, 160),
      platform: String(item.platform || "douyin").trim().toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 24) || "douyin",
      name: String(item.name || "").replace(/[\r\n\0]/g, "").trim().slice(0, 120),
      buyerQuote: String(item.buyerQuote || "").trim().slice(0, 160),
      hookOrReply: String(item.hookOrReply || "").trim().slice(0, 160),
      updatedAt: String(item.updatedAt || "").trim().slice(0, 40)
    }))
    .filter((item) => item.name);
  const counts = leadsDoc?.counts && typeof leadsDoc.counts === "object" ? leadsDoc.counts : {};
  const hasLeadList = Array.isArray(leadsDoc?.leads) || Array.isArray(leadsDoc?.handoffQueue);
  const pendingHandoff = hasLeadList ? handoffLeads.length : Math.max(0, Number(counts.pendingHandoff) || 0);
  const todayLeads = Math.max(0, Number(counts.todayLeads) || 0);
  const leadAlert = pendingHandoff > 0 ? "RED_HANDOFF" : (todayLeads > 0 ? "AMBER_LEAD" : "IDLE");
  const patrol = runDoc && typeof runDoc === "object" && runDoc.task
    ? {
        task: String(runDoc.task || "").slice(0, 40),
        platform: String(runDoc.platform || "").slice(0, 24),
        state: String(runDoc.state || "").slice(0, 24),
        status: String(runDoc.status || "").slice(0, 24),
        detail: String(runDoc.detail || "").slice(0, 120),
        at: Number(runDoc.at) || 0
      }
    : null;
  return { leadAlert, pendingHandoff, todayLeads, handoffLeads, patrol };
}

function createPhoneMatrix({ dataDir, onChange = () => {}, adbPath = findAdb(), run = runFile, isLaixiRunning = laixiRunning, now = Date.now,
  setTimer = setInterval, clearTimer = clearInterval }) {
  const file = path.join(dataDir, "devices.json");
  let saved = { version: 1, devices: {}, groups: [] };
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (value?.version === 1 && value.devices && typeof value.devices === "object") saved = { version: 1, devices: value.devices, groups: Array.isArray(value.groups) ? value.groups : [] };
  } catch { /* First run: nothing saved yet. */ }
  const save = () => { try { fs.mkdirSync(dataDir, { recursive: true }); writeJsonAtomic(file, saved); } catch { /* Names are kept in memory until the next save works. */ } };
  const live = new Map(); // serial -> { state, model, detail, detailAt, runtime, runtimeAt }
  const runtimeEpochs = new Map(); // serial -> monotonic generation counter
  const serialLocks = new Map(); // serial -> tail Promise
  let tmpSeq = 0;
  let error = "", laixi = false, timer = null, polling = false;

  const bumpEpoch = (serial) => {
    const next = (runtimeEpochs.get(serial) || 0) + 1;
    runtimeEpochs.set(serial, next);
    return next;
  };
  const withSerialLock = (serial, task) => {
    const prev = serialLocks.get(serial) || Promise.resolve();
    const next = prev.then(task, task);
    serialLocks.set(serial, next.catch(() => {}));
    return next;
  };

  const adb = (args, timeout = 8000) => run(adbPath, args, timeout);
  const emit = () => { try { onChange(snapshot()); } catch { /* The page reads the state again when it opens. */ } };

  function remember(serial, model) {
    if (saved.devices[serial]) return false;
    const numbers = Object.values(saved.devices).map((device) => Number(device.number) || 0);
    saved.devices[serial] = { number: (numbers.length ? Math.max(...numbers) : 0) + 1, name: model || "", note: "", group: "", firstSeenAt: new Date(now()).toISOString() };
    return true;
  }

  async function readDetail(serial) {
    const shell = (command) => adb(["-s", serial, "shell", command]).catch(() => "");
    const [props, battery, size] = await Promise.all([
      shell("getprop ro.product.brand; getprop ro.product.model; getprop ro.build.version.release"),
      shell("dumpsys battery"),
      shell("wm size")
    ]);
    const [brand = "", model = "", android = ""] = String(props).split(/\r?\n/).map((value) => value.trim());
    return { brand, model, android, ...parseBattery(battery), screen: parseSize(size) };
  }

  async function readRuntime(serial) {
    const out = await adb([
      "-s", serial, "shell",
      `cat ${MOBILE_FILES_DIR}/matrix_leads.json 2>/dev/null; echo "${RUNTIME_SPLIT}"; cat ${MOBILE_FILES_DIR}/run_state.json 2>/dev/null`
    ], 6000).catch(() => "");
    return parsePhoneRuntime(out);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      laixi = await Promise.resolve(isLaixiRunning()).catch(() => false);
      if (!adbPath) { error = "没找到 ADB 工具，暂时连不上手机。"; live.clear(); emit(); return; }
      const devices = parseDevices(await adb(["devices", "-l"]));
      error = "";
      let changed = false;
      const seen = new Set();
      for (const device of devices) {
        seen.add(device.serial);
        const current = live.get(device.serial) || {};
        live.set(device.serial, { ...current, state: device.state, model: device.model || current.model || "" });
        if (device.state === "device") changed = remember(device.serial, device.model) || changed;
      }
      for (const serial of [...live.keys()]) if (!seen.has(serial)) live.delete(serial);
      // Details for online phones, a few at a time, refreshed now and then for the battery.
      const due = [...live.entries()].filter(([, item]) => item.state === "device" && (!item.detailAt || now() - item.detailAt > DETAIL_REFRESH_MS)).map(([serial]) => serial);
      for (let i = 0; i < due.length; i += DETAIL_CONCURRENCY) {
        await Promise.all(due.slice(i, i + DETAIL_CONCURRENCY).map(async (serial) => {
          const detail = await readDetail(serial);
          const item = live.get(serial);
          if (item) live.set(serial, { ...item, detail, detailAt: now() });
          const record = saved.devices[serial];
          if (record && !record.name && detail.model) { record.name = detail.model; changed = true; }
        }));
      }
      const runtimeDue = [...live.entries()]
        .filter(([, item]) => item.state === "device" && (!item.runtimeAt || now() - item.runtimeAt >= LEADS_REFRESH_MS))
        .map(([serial]) => serial);
      for (let i = 0; i < runtimeDue.length; i += DETAIL_CONCURRENCY) {
        await Promise.all(runtimeDue.slice(i, i + DETAIL_CONCURRENCY).map(async (serial) => {
          const epochBefore = runtimeEpochs.get(serial) || 0;
          const runtime = await readRuntime(serial);
          if ((runtimeEpochs.get(serial) || 0) !== epochBefore) return;
          const item = live.get(serial);
          if (item) live.set(serial, { ...item, runtime, runtimeAt: now() });
        }));
      }
      if (changed) save();
    } catch (failure) {
      error = failure?.code === "ENOENT" ? "ADB 工具打不开，请重新安装软件。" : "读取手机列表失败，稍后会自动重试。";
    } finally {
      polling = false;
      emit();
    }
  }

  function snapshot() {
    const devices = [...new Set([...live.keys(), ...Object.keys(saved.devices)])].map((serial) => {
      const item = live.get(serial), record = saved.devices[serial] || {};
      const runtime = item?.state === "device" ? item?.runtime : null;
      return {
        serial, state: item?.state || "disconnected", number: record.number || null, name: record.name || item?.detail?.model || item?.model || serial,
        note: record.note || "", group: record.group || "", brand: item?.detail?.brand || "", model: item?.detail?.model || item?.model || "",
        android: item?.detail?.android || "", battery: item?.detail?.battery ?? null, charging: item?.detail?.charging ?? null, screen: item?.detail?.screen || null,
        leadAlert: runtime?.leadAlert || "IDLE",
        pendingHandoff: runtime?.pendingHandoff || 0,
        todayLeads: runtime?.todayLeads || 0,
        handoffLeads: runtime?.handoffLeads || [],
        patrol: runtime?.patrol || null
      };
    }).sort((a, b) => (a.number || 9999) - (b.number || 9999) || a.serial.localeCompare(b.serial));
    const handoffQueue = devices
      .filter((device) => device.state === "device" && device.handoffLeads.length > 0)
      .flatMap((device) => device.handoffLeads.map((lead) => ({
        ...lead,
        serial: device.serial,
        phoneNumber: device.number,
        phoneName: device.name
      })))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    // Only groups some phone is in; an emptied group drops out of the filter.
    return {
      adb: Boolean(adbPath),
      error,
      laixiRunning: laixi,
      groups: [...new Set(devices.map((device) => device.group).filter(Boolean))],
      handoffQueue,
      devices
    };
  }

  function update(serial, fields = {}) {
    const record = saved.devices[String(serial)];
    if (!record) throw Object.assign(new Error("没有找到这部手机。"), { code: "PHONE_NOT_FOUND" });
    if (fields.name !== undefined) record.name = String(fields.name).trim().slice(0, 30);
    if (fields.note !== undefined) record.note = String(fields.note).trim().slice(0, 100);
    if (fields.number !== undefined) {
      const number = Math.round(Number(fields.number));
      if (!Number.isInteger(number) || number < 1 || number > 9999) throw Object.assign(new Error("编号要是 1–9999 的数字。"), { code: "PHONE_NUMBER_INVALID" });
      record.number = number;
    }
    if (fields.group !== undefined) {
      const group = String(fields.group).trim().slice(0, 20);
      record.group = group;
    }
    save(); emit();
    return snapshot();
  }

  // A phone that is no longer plugged in can be taken off the list.
  function forget(serial) {
    if (live.get(String(serial))?.state === "device") throw Object.assign(new Error("这部手机还连着，拔掉后才能移除。"), { code: "PHONE_STILL_CONNECTED" });
    delete saved.devices[String(serial)];
    save(); emit();
    return snapshot();
  }

  // Wakes the phone, pauses phone-side Autopilot for 15 minutes, and brings the buyer's platform app to front.
  async function takeoverOpen(serial, { platform = "" } = {}) {
    const targetSerial = String(serial || "").trim();
    if (live.get(targetSerial)?.state !== "device") throw Object.assign(new Error("这部手机当前不在线。"), { code: "PHONE_OFFLINE" });
    const cleanPlatform = String(platform || "").trim().toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 24);
    const pkg = PLATFORM_PACKAGES[cleanPlatform] || "";
    try {
      await adb(["-s", targetSerial, "shell", "input", "keyevent", "224"], 5000);
      await adb(["-s", targetSerial, "shell", "wm", "dismiss-keyguard"], 5000).catch(() => {});
      await adb([
        "-s", targetSerial, "shell", "am", "broadcast",
        "-n", `${MOBILE_PKG}/.ScheduleReceiver`,
        "-a", `${MOBILE_PKG}.LEAD_ACTION`,
        "--es", "action", "hold_autopilot",
        "--ei", "minutes", "15"
      ], 5000).catch(() => {});
      if (pkg) {
        const monkeyOut = await adb(["-s", targetSerial, "shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"], 8000);
        if (!/Events injected:\s*1/.test(String(monkeyOut || ""))) {
          throw Object.assign(new Error("这部手机上还没装对应的平台 App。"), { code: "PHONE_APP_MISSING" });
        }
      }
    } catch (err) {
      if (/^PHONE_/.test(String(err?.code || ""))) throw err;
      throw Object.assign(new Error("手机连接不稳定或没响应，请检查数据线后重试。"), { code: "PHONE_ADB_FAILED" });
    }
    return snapshot();
  }

  // Clears a phone's red takeover light serialized per phone, without shell-quoting user strings.
  async function markTakenOver(serial, { id = "", platform = "", name = "" } = {}) {
    const targetSerial = String(serial || "").trim();
    const cleanPlatform = String(platform || "").trim().toLowerCase();
    const cleanName = String(name || "").replace(/[\r\n\0]/g, "").trim().slice(0, 120);
    const cleanId = String(id || "").replace(/[\r\n\0]/g, "").trim().slice(0, 160);
    if (live.get(targetSerial)?.state !== "device") throw Object.assign(new Error("这部手机当前不在线。"), { code: "PHONE_OFFLINE" });
    if (!/^[a-z0-9_.-]{1,24}$/.test(cleanPlatform) || (!cleanName && !cleanId)) {
      throw Object.assign(new Error("缺少要归档的线索信息。"), { code: "PHONE_LEAD_INVALID" });
    }
    const normName = cleanName.replace(/^@+/, "");
    const leadKey = cleanId || `${cleanPlatform.split(".")[0]}|${normName}`;
    const matchesLead = (lead) => {
      const rawId = String(lead?.id || "").trim();
      const rawPlat = (String(lead?.platform || "").trim().toLowerCase() || "douyin").split(".")[0];
      const rawName = String(lead?.name || "").replace(/[\r\n\0]/g, "").trim().replace(/^@+/, "");
      if (cleanId && rawId && rawId === cleanId) return true;
      if (`${rawPlat}|${rawName}` === `${cleanPlatform.split(".")[0]}|${normName}`) return true;
      if (normName && rawPlat === cleanPlatform.split(".")[0] && (rawName === normName || rawName.slice(0, 60) === normName.slice(0, 60))) return true;
      return false;
    };

    return withSerialLock(targetSerial, async () => {
      if (live.get(targetSerial)?.state !== "device") throw Object.assign(new Error("这部手机当前不在线。"), { code: "PHONE_OFFLINE" });
      bumpEpoch(targetSerial);

      try {
        const raw = await adb(["-s", targetSerial, "shell", `cat ${MOBILE_FILES_DIR}/matrix_leads.json 2>/dev/null`], 6000);
        const doc = parseJsonSafe(raw);
        if (doc && Array.isArray(doc.leads)) {
          const nowIso = new Date(now()).toISOString().slice(0, 19);
          for (const lead of doc.leads) {
            if (matchesLead(lead)) {
              lead.stage = "TAKEN_OVER";
              lead.stageLabel = "已接管转微信";
              lead.needsHumanTakeover = false;
              lead.updatedAt = nowIso;
            }
          }
          const remaining = doc.leads.filter((lead) => lead?.needsHumanTakeover === true || lead?.stage === "DM_HANDOFF");
          doc.handoffQueue = remaining;
          doc.counts = {
            ...(doc.counts && typeof doc.counts === "object" ? doc.counts : {}),
            pendingHandoff: remaining.length,
            takenOver: doc.leads.filter((lead) => lead?.stage === "TAKEN_OVER").length
          };
          doc.alertLight = remaining.length > 0 ? "RED_HANDOFF" : ((Number(doc.counts.todayLeads) || 0) > 0 ? "AMBER_LEAD" : "IDLE");
          doc.alertText = remaining.length > 0 ? `${remaining.length} 位已回私信 · 待人工接管转微信` : "暂无待接管线索";
          const seq = ++tmpSeq;
          const tmpLocal = path.join(os.tmpdir(), `xiaoxi-leads-${process.pid}-${now()}-${seq}.json`);
          try {
            fs.writeFileSync(tmpLocal, JSON.stringify(doc), "utf8");
            const remoteTmp = `${MOBILE_FILES_DIR}/matrix_leads.${seq}.pc.tmp`;
            await adb(["-s", targetSerial, "push", tmpLocal, remoteTmp], 8000);
            await adb(["-s", targetSerial, "shell", `mv ${remoteTmp} ${MOBILE_FILES_DIR}/matrix_leads.json`], 5000);
          } finally {
            try { fs.rmSync(tmpLocal, { force: true }); } catch {}
          }
        }

        // Push JSON command file + fixed-token broadcast so phone internal storage syncs without shell-quoting names.
        const actSeq = ++tmpSeq;
        const actLocal = path.join(os.tmpdir(), `xiaoxi-lead-act-${process.pid}-${now()}-${actSeq}.json`);
        try {
          fs.writeFileSync(actLocal, JSON.stringify({ action: "mark_taken_over", id: cleanId, platform: cleanPlatform, name: normName, at: now() }), "utf8");
          const remoteActTmp = `${MOBILE_FILES_DIR}/lead_action.${actSeq}.tmp`;
          await adb(["-s", targetSerial, "push", actLocal, remoteActTmp], 6000);
          await adb(["-s", targetSerial, "shell", `mv ${remoteActTmp} ${MOBILE_FILES_DIR}/lead_action.json`], 5000);
          await adb([
            "-s", targetSerial, "shell", "am", "broadcast",
            "-n", `${MOBILE_PKG}/.ScheduleReceiver`,
            "-a", `${MOBILE_PKG}.LEAD_ACTION`,
            "--es", "action", "sync_from_file"
          ], 5000).catch(() => {});
        } finally {
          try { fs.rmSync(actLocal, { force: true }); } catch {}
        }
      } catch (err) {
        if (/^PHONE_/.test(String(err?.code || ""))) throw err;
        throw Object.assign(new Error("归档线索失败，请检查手机连接后重试。"), { code: "PHONE_ADB_FAILED" });
      }

      bumpEpoch(targetSerial);
      const item = live.get(targetSerial);
      if (item?.runtime) {
        const nextHandoffs = (item.runtime.handoffLeads || []).filter((lead) => lead.id !== leadKey && !matchesLead(lead));
        item.runtime = {
          ...item.runtime,
          handoffLeads: nextHandoffs,
          pendingHandoff: nextHandoffs.length,
          leadAlert: nextHandoffs.length > 0 ? "RED_HANDOFF" : (item.runtime.todayLeads > 0 ? "AMBER_LEAD" : "IDLE")
        };
        emit();
      }
      return snapshot();
    });
  }

  return {
    adbPath, snapshot, update, forget, takeoverOpen, markTakenOver, poll,
    start() { if (!timer) { void poll(); timer = setTimer(() => void poll(), POLL_MS); timer?.unref?.(); } },
    stop() { clearTimer(timer); timer = null; },
    // On closing: adb leaves its server running after the app exits (seen 2026-11-19). End it, unless
    // 来喜 is open: it shares the same server.
    async endServer() {
      if (!adbPath || await Promise.resolve(isLaixiRunning({ unknownAs: true })).catch(() => true) !== false) return false;
      await adb(["kill-server"], 5000).catch(() => {}); return true;
    }
  };
}

function runFile(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error && !stdout) reject(error); else resolve(String(stdout || ""));
    });
  });
}

// 来喜 and this app both drive the phones through ADB; running both makes phones drop off.
function laixiRunning({ unknownAs = false } = {}) {
  if (os.platform() !== "win32") return Promise.resolve(false);
  return runFile("tasklist.exe", ["/FI", "IMAGENAME eq Laixi.exe", "/NH"], 5000).then((out) => /Laixi\.exe/i.test(out)).catch(() => unknownAs);
}

module.exports = { VENDOR_DIR, createPhoneMatrix, findAdb, adbCandidates, parseDevices, parseBattery, parseSize, parsePhoneRuntime };
