const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isWindowRefusal, inputWindow } = require("../../src/shared/wechat-foreground.cjs");
const { writeJsonAtomic } = require("../../src/main/atomic-file.cjs");
const { readWindowTitles } = require("./window_title_reader.cjs");
const {
  focusWechatWindow,
  inputWechatMessageDraft,
  inputWechatSearchQuery,
  isPreparedWechatRpaLayout,
  openWechatSearchResult,
  discardSearchCapture,
  verifyWechatCurrentConversation
} = require("./wechat_window_driver.cjs");
const { NAME_SEGMENT_REASON, isVerifiedWechatSearchResultMode } = require("./wechat_search_result_resolver.cjs");
const { titleNearNames } = require("./wechat_header_title.cjs");
const { discardTitleCapture } = require("./wechat_title_strip.cjs");

const DEFAULT_STATE = {
  version: 1,
  calibrated: false,
  target_selected: false,
  conversation_located: false,
  conversation_verified: false,
  dry_run: true,
  selected_customer: null,
  task_context: null,
  conversation_title: "",
  conversation_verification_mode: "",
  vision_title_band: null,
  conversation_token: "",
  conversation_title_mode: "",
  located_window_title: "",
  search_input_done: false,
  search_result_clicked: false,
  search_query: "",
  message_input_done: false,
  message_draft: "",
  send_gate_status: "blocked",
  send_gate_reason: "",
  real_send_armed: false,
  real_send_enabled: false,
  real_send_clicked: false,
  real_send_status: "not_sent",
  real_send_reason: "",
  post_send_verified: false,
  post_send_status: "not_checked",
  post_send_reason: "",
  message_bubble_verified: false,
  message_bubble_status: "not_checked",
  message_bubble_reason: "",
  wechat_account_id: "",
  window_pid: 0,
  window_handle: "",
  window_process_name: "",
  real_send_attempts: {},
  queue_dry_run_count: 0,
  queue_dry_run_passed: false,
  queue_dry_run_results: [],
  last_result: "idle",
  blocked_reason: ""
};

function statePath(baseDir) {
  return path.join(baseDir, "state.json");
}

function logPath(baseDir) {
  return path.join(baseDir, "run_logs.jsonl");
}

function contactsPath(baseDir) {
  return path.join(baseDir, "contacts.json");
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return {};
  }
}

function loadState(baseDir = __dirname) {
  const filePath = statePath(baseDir);
  if (!fs.existsSync(filePath)) return { ...DEFAULT_STATE };
  return { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) };
}

function saveState(baseDir, state) {
  fs.mkdirSync(baseDir, { recursive: true });
  writeJsonAtomic(statePath(baseDir), state, { trailingNewline: false });
}

function readLogs(baseDir = __dirname, limit = 50) {
  let fd;
  try {
    // Every executor reply includes the log tail. Do not parse the entire batch for each step.
    fd = fs.openSync(logPath(baseDir), "r");
    let end = fs.fstatSync(fd).size;
    const tail = [];
    let carry = Buffer.alloc(0);
    while (end > 0 && tail.length < limit) {
      // Grow geometrically for a single long record instead of repeatedly copying its whole tail.
      const size = Math.min(end, Math.max(16 * 1024, carry.length));
      end -= size;
      const block = Buffer.allocUnsafe(size);
      const bytes = fs.readSync(fd, block, 0, size, end);
      const data = Buffer.concat([block.subarray(0, bytes), carry]);
      // Split on LF bytes before decoding so a multibyte character may straddle two reads.
      const start = end === 0 ? 0 : data.indexOf(10) + 1;
      if (end && !start) { carry = data; continue; }
      carry = data.subarray(0, start);
      const lines = data.toString("utf8", start).split(/\r?\n/u);
      for (let i = lines.length - 1; i >= 0 && tail.length < limit; i--) {
        if (!lines[i]) continue;
        try { tail.push(JSON.parse(lines[i])); } catch { /* An interrupted log line is not a receipt. */ }
      }
    }
    return tail;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const contactsCache = new Map();

function readContactsEntry(baseDir = __dirname) {
  const filePath = path.resolve(contactsPath(baseDir));
  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    contactsCache.delete(filePath);
    return null;
  }
  const cached = contactsCache.get(filePath);
  if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached;
  }
  const raw = readJson(filePath);
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw.contacts) ? raw.contacts : [];
  const normalized = rows
    .map((row) => {
      const remark = String(row.remark ?? "").trim();
      const nickname = String(row.nickname ?? row.nick_name ?? "").trim();
      const wxid = String(row.wxid ?? row.username ?? row.user_name ?? "").trim();
      const wechatId = String(row.wechatId ?? row.wechat_id ?? row.alias ?? "").trim();
      const name = String(row.name || remark || nickname || wechatId).trim();
      if (!name) return null;
      return {
        id: String(row.id || wxid || wechatId || name),
        name,
        remark,
        nickname,
        wxid,
        wechatId,
        wechatAccountId: String(row.wechatAccountId ?? row.wechat_account_id ?? "").trim(),
        tag: String(row.tag ?? row.label ?? ""),
        lastTouch: String(row.lastTouch ?? row.last_touch ?? ""),
        allowed: row.allowed !== false,
        source: String(row.source ?? ""),
        syncedAt: String(row.syncedAt ?? row.synced_at ?? "")
      };
    })
    .filter(Boolean)
    .map((row, index) => ({ ...row, id: row.id || String(index + 1) }));

  const entry = {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    rows: normalized,
    titleNearCache: new Map()
  };
  // A multipart task creates a short-lived directory for each part.
  if (!cached && contactsCache.size >= 12) contactsCache.delete(contactsCache.keys().next().value);
  contactsCache.set(filePath, entry);
  return entry;
}

function readContacts(baseDir = __dirname) {
  const entry = readContactsEntry(baseDir);
  return entry ? entry.rows.map((row) => ({ ...row })) : [];
}

function cachedTitleNearNames(baseDir, contacts, customer) {
  const entry = readContactsEntry(baseDir);
  if (!entry) return titleNearNames(contacts, customer);
  const cacheKey = `${String(customer?.id ?? "")}\0${String(customer?.name ?? "")}`;
  if (entry.titleNearCache.has(cacheKey)) {
    return [...entry.titleNearCache.get(cacheKey)];
  }
  const near = titleNearNames(entry.rows, customer);
  entry.titleNearCache.set(cacheKey, near);
  return [...near];
}

function customerSearchQuery(customer) {
  return String(customer?.wechatId || customer?.remark || customer?.nickname || customer?.name || "").trim();
}

function isInvalidWechatIdPlaceholder(value) {
  return /^(?:unknown|null|undefined|none|n\/a|未设置|暂无|无|-+)$/iu.test(String(value || "").trim());
}

const SEARCH_FALLBACK_RULES = Object.freeze({ noResult: "search-r017", invalidPlaceholder: "search-r018" });

// Emoji, symbols and decorations in a remark or nickname («✳💰何气生») are not found by WeChat's
// contact search and sent the search to 搜一搜 on customer computers (2026-11-19). Search by the
// words of the name; the opened chat is still checked against the full name.
// WeChat's built-in emoji, stored in names as text codes ("[呲牙]", "[Facepalm]") but shown as pictures.
// Typed into the search box a code finds nobody (dev machine, 2026-11-26), so it is left out of the query;
// the result row still has to be named exactly as written, code included. Only these codes: a remark tag
// such as "[重要]" or "[VIP]" is real text that WeChat does find.
const WECHAT_EMOJI_CODES = new Set([
  "微笑 撇嘴 色 发呆 得意 流泪 害羞 闭嘴 睡 大哭 尴尬 发怒 调皮 呲牙 惊讶 难过 酷 冷汗 抓狂 吐 偷笑 愉快 可爱 白眼 傲慢 饥饿 困 惊恐 流汗 憨笑 悠闲 大兵 奋斗 咒骂 疑问 嘘 晕 疯了 折磨",
  "衰 骷髅 敲打 再见 擦汗 抠鼻 鼓掌 糗大了 坏笑 左哼哼 右哼哼 哈欠 鄙视 委屈 快哭了 阴险 亲亲 吓 可怜 菜刀 西瓜 啤酒 篮球 乒乓 咖啡 饭 猪头 玫瑰 凋谢 嘴唇 爱心 心碎 蛋糕 闪电 炸弹 刀",
  "足球 瓢虫 便便 月亮 太阳 礼物 拥抱 强 弱 握手 胜利 抱拳 勾引 拳头 差劲 爱你 NO OK 爱情 飞吻 跳跳 发抖 怄火 转圈 磕头 回头 跳绳 投降 激动 乱舞 献吻 左太极 右太极 嘿哈 捂脸 奸笑",
  "机智 皱眉 耶 吃瓜 加油 汗 天啊 Emm 社会社会 旺柴 好的 打脸 哇 翻白眼 666 让我看看 叹气 苦涩 裂开 爆竹 烟花 福 红包 發 合十 破涕为笑 笑脸 生病 脸红 恐惧 失望 无语 鬼魂 强壮 庆祝",
  "Smile Grimace Drool Scowl CoolGuy Sob Shy Silent Sleep Cry Awkward Angry Tongue Grin Surprise Frown Ruthless",
  "Blush Scream Puke Chuckle Joyful Slight Smug Hungry Drowsy Panic Sweat Laugh Commando Determined Scold",
  "Shocked Shhh Dizzy Tormented Toasted Skull Hammer Wave Speechless NosePick Clap Shame Trick Bah! Yawn",
  "Pooh-pooh Shrunken TearingUp Sly Kiss Wrath Whimper Cleaver Watermelon Beer Basketball PingPong Coffee Rice",
  "Pig Rose Wilt Lips Heart BrokenHeart Cake Lightning Bomb Dagger Soccer Ladybug Poop Moon Sun Gift Hug",
  "ThumbsUp ThumbsDown Shake Peace Fight Beckon Fist Pinky RockOn Nuh-uh Love Facepalm Smirk Smart Concerned",
  "Yeah! Hey Onlooker GoForIt Sweats OMG Respect Doge NoProb MyBad Wow Boring Awesome LetMeSee Sigh Hurt Broken",
  "Worship Party Firecracker Fireworks Blessing Packet"
].join(" ").split(" "));
function searchableName(value) {
  const text = String(value || "").trim();
  // Emoji and decorative symbols only; ①、™、full-width letters stay as written, since WeChat does not fold them.
  const stripped = text.replace(/\[([^\[\]]{1,12})\]/gu, (code, inner) => WECHAT_EMOJI_CODES.has(inner) ? "" : code)
    .replace(/(?![\u00A9\u00AE\u2122])(?:[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]|[\u2600-\u27BF\u2B00-\u2BFF])/gu, "").replace(/\s+/gu, " ").trim();
  return stripped !== text && [...stripped.replace(/\s/gu, "")].length >= 2 ? stripped : text;
}
// One unbroken part of the name, for a second search when the whole name lists nobody: WeChat does not find a name whose
// emoji sit between its words once they are left out, and one customer computer (1.4.33, 2026-12-22) lost the character
// after every "-" while typing. The part with the most text wins (a Chinese character counts twice); "" when there is
// none of 3+ characters, or the name has no break. The chat title is still checked against the full name.
function nameSegment(value) {
  const parts = String(value || "").normalize("NFC").match(/[\p{L}\p{N}]+/gu) || [];
  if (parts.length < 2 && parts[0] === searchableName(value)) return "";
  const weight = (part) => [...part].reduce((sum, character) => sum + (/\p{Script=Han}/u.test(character) ? 2 : 1), 0);
  const best = parts.filter((part) => [...part].length >= 3).sort((a, b) => weight(b) - weight(a))[0] || "";
  return best === searchableName(value) ? "" : best;
}
function customerSearchPlan(customer) {
  const wechatId = String(customer?.wechatId || "").trim();
  const nameQuery = searchableName(customer?.remark || customer?.nickname || customer?.name || "");
  if (!wechatId || isInvalidWechatIdPlaceholder(wechatId)) {
    return { query: nameQuery, queryType: "name_fallback", fallbackReason: !wechatId ? "wechat_id_empty" : "wechat_id_invalid_placeholder", fallbackRuleId: !wechatId ? "" : SEARCH_FALLBACK_RULES.invalidPlaceholder };
  }
  return { query: wechatId, queryType: "wechat_id", fallbackQuery: nameQuery, fallbackRuleId: SEARCH_FALLBACK_RULES.noResult };
}

function appendLog(baseDir, action, result) {
  const entry = {
    id: Date.now(),
    time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    action,
    result
  };
  fs.mkdirSync(baseDir, { recursive: true });
  fs.appendFileSync(logPath(baseDir), `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

function output(ok, action, state, extra = {}) {
  return {
    ok,
    action,
    state,
    contacts: readContacts(extra.baseDir),
    logs: readLogs(extra.baseDir),
    ...extra
  };
}

function status(baseDir = __dirname) {
  const state = loadState(baseDir);
  return output(true, "status", state, { baseDir });
}

function calibrate(baseDir = __dirname) {
  const state = {
    ...loadState(baseDir),
    calibrated: true,
    dry_run: true,
    last_result: "calibrated",
    blocked_reason: ""
  };
  saveState(baseDir, state);
  appendLog(baseDir, "窗口校准", "dry-run 校准完成，未操作微信窗口");
  return output(true, "calibrate", state, { baseDir });
}

function focusWechatWindowDryRun(baseDir = __dirname, driver = focusWechatWindow) {
  const state = loadState(baseDir);
  const result = driver();
  if (!result.ok) {
    const reason = wechatWindowReason(result);
    return block(baseDir, "窗口拉起", state, reason, wechatWindowBlockText(reason));
  }

  const nextState = {
    ...state,
    window_pid: Number.isFinite(Number(result.pid)) && Number(result.pid) > 0 ? Number(result.pid) : 0,
    window_handle: String(result.hWnd ?? "").trim(),
    window_process_name: String(result.processName ?? "").trim(),
    located_window_title: result.title ?? state.located_window_title,
    last_result: "wechat_window_focused",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "窗口拉起", `已拉起窗口：${result.processName || "微信"}`);
  return output(true, "focus-wechat-window", nextState, { baseDir });
}

function block(baseDir, action, state, reason, result, extra = {}) {
  const nextState = {
    ...state,
    last_result: "blocked",
    blocked_reason: reason
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, action, result);
  return output(false, action, nextState, { baseDir, blocked_reason: reason, ...extra });
}

function blockSendGate(baseDir, state, reason, result, source) {
  return block(
    baseDir,
    "发前安全检查 dry-run",
    {
      ...state,
      send_gate_status: "blocked",
      send_gate_reason: reason,
      real_send_armed: false,
      real_send_enabled: false,
      real_send_clicked: false,
      real_send_status: "blocked",
      real_send_reason: reason,
      message_bubble_verified: false,
      message_bubble_status: "not_checked",
      message_bubble_reason: ""
    },
    reason,
    result,
    isWindowRefusal(source) ? { safety_diagnostics: inputWindow(source) } : {}
  );
}

function blockPostSend(baseDir, state, reason, result) {
  return block(
    baseDir,
    "发送后验证 dry-run",
    { ...state, post_send_verified: false, post_send_status: "blocked", post_send_reason: reason },
    reason,
    result
  );
}

function blockMessageBubble(baseDir, state, reason, result) {
  return block(
    baseDir,
    "消息气泡验证",
    { ...state, message_bubble_verified: false, message_bubble_status: "blocked", message_bubble_reason: reason },
    reason,
    result
  );
}

function clearConversationState(state, reason, extra = {}) {
  return {
    ...state,
    conversation_located: false,
    conversation_verified: false,
    conversation_title: "",
    conversation_verification_mode: "",
    vision_title_band: null,
    conversation_token: "",
    conversation_title_mode: "",
    located_window_title: "",
    message_input_done: false,
    message_draft: "",
    send_gate_status: "blocked",
    send_gate_reason: reason,
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "blocked",
    real_send_reason: reason,
    post_send_verified: false,
    post_send_status: "blocked",
    post_send_reason: reason,
    message_bubble_verified: false,
    message_bubble_status: "blocked",
    message_bubble_reason: reason,
    ...extra
  };
}

function wechatWindowReason(result) {
  const reason = String(result?.reason || "");
  if ([
    "workflow_paused",
    "wechat_login_required",
    "wechat_focus_failed",
    "wechat_window_not_foreground",
    "wechat_user_active",
    "wechat_external_input_detected",
    "wechat_input_lease_unavailable",
    "wechat_target_changed",
    "wechat_window_not_ready",
    "wechat_window_ambiguous",
    "wechat_window_identity_mismatch",
    "personal_wechat_main_window_not_found",
    "wechat_window_not_found",
    "wechat_clipboard_restore_unsupported",
    "wechat_clipboard_read_failed",
    "wechat_window_identity_missing",
    "wechat_search_network_lookup_misclick",
    "wechat_search_result_landing_unverified",
    "exact_search_result_not_found",
    "search_result_identity_unverified",
    "powershell_output_invalid",
    "powershell_timeout",
    "powershell_failed"
  ].includes(reason)) return reason;
  return "wechat_operation_failed";
}

function wechatWindowBlockText(reason) {
  if (reason === "wechat_login_required") return "已阻断：微信需要完成登录确认";
  if (reason === "wechat_focus_failed") return "已阻断：微信窗口未获得前台焦点";
  if (reason === "wechat_window_not_foreground") return "已停止：你已切换到其他窗口，系统不会把微信抢回前台";
  if (reason === "wechat_user_active") return "已延后：电脑尚未达到连续空闲的安全条件，本次没有操作微信";
  if (reason === "wechat_external_input_detected") return "已延后：操作期间检测到输入状态变化，本次没有操作微信";
  if (reason === "wechat_input_lease_unavailable") return "已阻断：无法锁定电脑输入状态，本次没有操作微信";
  if (reason === "wechat_target_changed") return "已阻断：点击目标窗口发生变化，本次没有操作微信";
  if (reason === "wechat_window_not_ready") return "已阻断：已找到微信窗口，但当前窗口尺寸不可操作";
  if (reason === "wechat_window_ambiguous") return "已阻断：检测到多个个人微信主窗口";
  if (reason === "wechat_window_identity_mismatch") return "已阻断：微信窗口在操作过程中发生变化";
  if (reason === "personal_wechat_main_window_not_found") return "已阻断：未识别到个人微信主窗口";
  if (reason === "powershell_timeout") return "已阻断：微信窗口适配程序执行超时";
  if (reason === "powershell_failed") return "已阻断：微信窗口适配程序启动失败，请检查权限或安全软件";
  if (reason === "wechat_window_not_found") return "已阻断：未找到微信窗口";
  if (reason === "wechat_clipboard_restore_unsupported") return "已停止：剪贴板包含暂不支持保存的特殊格式，原内容未覆盖";
  if (reason === "wechat_clipboard_read_failed") return "已停止：无法读取剪贴板，可能正被其他程序占用，请稍后重试";
  if (reason === "wechat_window_identity_missing") return "已停止：缺少已确认的微信窗口身份，请重新启动任务";
  if (reason === "wechat_search_network_lookup_misclick") return "已停止：误点网络查找入口，资料弹窗已关闭，当前联系人已隔离";
  if (reason === "wechat_search_result_landing_unverified") return "已暂停：点击后无法核验落点界面，不会自动重试";
  if (reason === "exact_search_result_not_found") return "已停止：未找到指定联系人的准确搜索结果";
  if (reason === "search_result_identity_unverified") return "已暂停：搜索结果身份无法唯一确认，本次没有点击，也不会自动跳过";
  if (reason === "powershell_output_invalid") return "已停止：微信操作程序没有返回有效结果，请提交本次诊断";
  return "已停止：微信操作失败，尚未取得具体原因，请提交本次诊断";
}

function send(baseDir = __dirname, options = {}) {
  const state = loadState(baseDir);
  const dryRun = options.dryRun !== false;
  const message = String(options.message ?? state.message_draft ?? "").trim();

  if (!state.calibrated) {
    return blockSendGate(baseDir, state, "not_calibrated", "已阻断：窗口未校准");
  }

  if (!state.target_selected && !options.target) {
    return blockSendGate(baseDir, state, "no_whitelist_customer", "已阻断：暂无白名单客户");
  }

  if (!state.conversation_verified) {
    return blockSendGate(baseDir, state, "conversation_not_verified", "已阻断：会话未验证");
  }

  if (!message) {
    return blockSendGate(baseDir, state, "empty_message", "已阻断：触达内容为空");
  }

  if (!state.message_input_done) {
    return blockSendGate(baseDir, state, "message_not_input", "已阻断：消息尚未输入到会话草稿");
  }

  if (String(state.message_draft ?? "").trim() !== message) {
    return blockSendGate(baseDir, state, "message_draft_changed", "已阻断：输入框内容与已校验草稿不一致");
  }

  if (!dryRun) return blockSendGate(baseDir, state, "real_send_unavailable", "已阻断：客户版不包含真实发送实验模块");

  const nextState = {
    ...state,
    dry_run: true,
    send_gate_status: "dry_run_passed",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "pending",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: "send_gate_dry_run_passed",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "发前安全检查 dry-run", "dry-run 通过，未发送真实消息");
  return output(true, "send", nextState, { baseDir });
}

function selectCustomer(baseDir = __dirname, customerId = "", contactsDir = baseDir) {
  const contacts = readContacts(contactsDir);
  const customer = contacts.find((row) => row.id === customerId);
  const state = loadState(baseDir);

  if (!customer) {
    return block(baseDir, "白名单选择", state, "customer_not_found", "已阻断：未找到联系人");
  }

  if (!customer.allowed) {
    return block(baseDir, "白名单选择", state, "customer_not_allowed", "已阻断：该客户不允许触达");
  }

  const nextState = {
    ...state,
    target_selected: true,
    conversation_located: false,
    conversation_verified: false,
    selected_customer: customer,
    // Names an OCR title read one Chinese character off could also be (wechat_header_title.cjs).
    title_near_names: cachedTitleNearNames(contactsDir, contacts, customer),
    conversation_title: "",
    conversation_verification_mode: "",
    vision_title_band: null,
    conversation_token: "",
    conversation_title_mode: "",
    located_window_title: "",
    search_input_done: false,
    search_result_clicked: false,
    search_query: "",
    message_input_done: false,
    message_draft: "",
    send_gate_status: "blocked",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    // The ledger keeps the previous contact's receipt; the key must not follow
    // the selection, or crash recovery would read that receipt for this contact.
    real_send_attempt_key: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    wechat_account_id: customer.wechatAccountId,
    window_pid: 0,
    window_handle: "",
    window_process_name: "",
    last_result: "customer_selected",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "白名单选择", `已选择：${customer.name}`);
  return output(true, "select-customer", nextState, { baseDir });
}

function clearCustomer(baseDir = __dirname) {
  const state = loadState(baseDir);
  const nextState = {
    ...DEFAULT_STATE,
    calibrated: state.calibrated,
    real_send_attempts: state.real_send_attempts ?? {},
    dry_run: true,
    last_result: "customer_cleared",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "白名单清空", "已清空当前客户和测试状态");
  return output(true, "clear-customer", nextState, { baseDir });
}

function verifyConversation(baseDir = __dirname, title = "") {
  const state = loadState(baseDir);
  const customerName = String(state.selected_customer?.name ?? "").trim();
  const conversationTitle = String(title).trim();

  if (!state.target_selected || !customerName) {
    return block(baseDir, "会话校验", state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  if (!conversationTitle) {
    return block(baseDir, "会话校验", state, "empty_conversation_title", "已阻断：会话标题为空");
  }

  if (!conversationTitle.includes(customerName)) {
    const nextState = clearConversationState(state, "conversation_mismatch", {
      conversation_title: conversationTitle,
      located_window_title: conversationTitle
    });
    return block(baseDir, "会话校验", nextState, "conversation_mismatch", "已阻断：会话标题不匹配");
  }

  const nextState = {
    ...state,
    conversation_located: true,
    conversation_verified: true,
    conversation_title: conversationTitle,
    located_window_title: conversationTitle,
    send_gate_status: "pending",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: "conversation_verified",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "会话校验", `已验证：${conversationTitle}`);
  return output(true, "verify-conversation", nextState, { baseDir });
}

function locateConversation(baseDir = __dirname, titleReader = readWindowTitles) {
  const state = loadState(baseDir);
  const customerName = String(state.selected_customer?.name ?? "").trim();

  if (!state.target_selected || !customerName) {
    return block(baseDir, "会话定位", state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  const title = titleReader().find((item) => item.includes(customerName));
  if (!title) {
    return block(baseDir, "会话定位", clearConversationState(state, "conversation_window_not_found"), "conversation_window_not_found", "已阻断：未找到匹配会话窗口");
  }

  const nextState = {
    ...state,
    conversation_located: true,
    conversation_verified: true,
    conversation_title: title,
    located_window_title: title,
    send_gate_status: "pending",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: "conversation_located",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "会话定位", `已定位：${title}`);
  return output(true, "locate-conversation", nextState, { baseDir });
}

function verifyWindowTitle(baseDir = __dirname, titleReader = readWindowTitles) {
  return locateConversation(baseDir, titleReader);
}

function openConversationDryRun(baseDir = __dirname, driver = focusWechatWindow, titleReader = readWindowTitles) {
  const state = loadState(baseDir);
  const customerName = String(state.selected_customer?.name ?? "").trim();

  if (!state.target_selected || !customerName) {
    return block(baseDir, "打开会话 dry-run", state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  const wechatWindow = driver();
  if (!wechatWindow.ok) {
    const reason = wechatWindowReason(wechatWindow);
    return block(baseDir, "打开会话 dry-run", clearConversationState(state, reason), reason, wechatWindowBlockText(reason));
  }

  const titles = [wechatWindow.title, ...titleReader()].filter(Boolean);
  const title = titles.find((item) => item.includes(customerName));
  if (!title) {
    const nextState = clearConversationState(state, "customer_conversation_not_found", { located_window_title: wechatWindow.title ?? "" });
    return block(baseDir, "打开会话 dry-run", nextState, "customer_conversation_not_found", "已阻断：未定位到客户会话");
  }

  const nextState = {
    ...state,
    conversation_located: true,
    conversation_verified: true,
    conversation_title: title,
    located_window_title: title,
    send_gate_status: "pending",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: "conversation_opened_dry_run",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "打开会话 dry-run", `已定位：${title}`);
  return output(true, "open-conversation-dry-run", nextState, { baseDir });
}

function searchConversationDryRun(baseDir = __dirname, searchDriver = inputWechatSearchQuery, titleReader = readWindowTitles) {
  const state = loadState(baseDir);
  const customerName = String(state.selected_customer?.name ?? "").trim();
  const searchPlan = customerSearchPlan(state.selected_customer);
  const searchQuery = searchPlan.query;

  if (!state.target_selected || !customerName || !searchQuery) {
    return block(baseDir, "搜索框输入 dry-run", state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  const inputResult = searchDriver(searchQuery);
  if (!inputResult.ok) {
    const reason = wechatWindowReason(inputResult);
    return block(baseDir, "搜索框输入 dry-run", clearConversationState(state, reason), reason, wechatWindowBlockText(reason),
      { safety_diagnostics: inputWindow(inputResult) });
  }

  const titles = [inputResult.title, ...titleReader()].filter(Boolean);
  const title = titles.find((item) => item.includes(customerName));
  const nextState = title ? {
    ...state,
    search_input_done: true,
    search_result_clicked: false,
    search_query: searchQuery,
    search_query_type: searchPlan.queryType,
    search_fallback_reason: searchPlan.fallbackReason || "",
    conversation_located: true,
    conversation_verified: true,
    conversation_title: title,
    located_window_title: title,
    send_gate_status: "pending",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: title ? "search_conversation_located" : "search_input_done",
    blocked_reason: ""
  } : clearConversationState(state, "search_conversation_not_found", {
    search_input_done: true,
    search_result_clicked: false,
    search_query: searchQuery,
    search_query_type: searchPlan.queryType,
    search_fallback_reason: searchPlan.fallbackReason || "",
    located_window_title: inputResult.title ?? "",
    last_result: "search_input_done",
    blocked_reason: ""
  });
  saveState(baseDir, nextState);
  appendLog(baseDir, "搜索框输入 dry-run", title ? `已输入并定位：${title}` : `已输入搜索关键词：${searchQuery}，未点击结果`);
  return output(true, "search-conversation-dry-run", nextState, { baseDir });
}

// "--vision-point 0.31,0.27,<sha256>,<xiaoxi-search-capture-….png>": the row the model named and the
// temp picture it read (wechat-vision-check.cjs).
function parseVisionPoint(value) {
  const match = String(value || "").match(/^(0\.\d{1,6}),(0\.\d{1,6}),([a-f0-9]{64}),(xiaoxi-search-capture-[a-f0-9]{32}\.png)$/u);
  return match ? { x: Number(match[1]), y: Number(match[2]), capture: match[3], reference: match[4] } : undefined;
}

function clickSearchResultDryRun(
  baseDir = __dirname,
  openResultDriver = openWechatSearchResult,
  titleReader = readWindowTitles,
  conversationVerifier = verifyWechatCurrentConversation,
  windowContext = {}
) {
  const operationStartedAt = Date.now();
  const state = loadState(baseDir);
  const customerName = String(state.selected_customer?.name ?? "").trim();
  const searchPlan = customerSearchPlan(state.selected_customer);
  const searchQuery = searchPlan.query;

  if (!state.target_selected || !customerName || !searchQuery) {
    return block(baseDir, "点击搜索结果 dry-run", state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  const openStartedAt = Date.now();
  const wechatId = String(state.selected_customer?.wechatId ?? "").trim();
  const exactWindow = {
    pid: Number(windowContext.pid) || undefined,
    hWnd: String(windowContext.hWnd || "").trim() || undefined,
    minIdleMs: Number(windowContext.minIdleMs) || 0,
    ...(windowContext.captureSearchFailure === true ? { captureSearchFailure: true } : {}),
    ...(windowContext.visionPoint ? { visionPoint: windowContext.visionPoint } : {}),
    searchQueryType: searchPlan.queryType,
    searchIdentity: { query: searchQuery, expectedName: customerName }
  };
  // Only the title check takes the near names (wechat_header_title.cjs), not the search.
  const titleWindow = Array.isArray(state.title_near_names) ? { ...exactWindow, titleNearNames: state.title_near_names } : exactWindow;
  let inputResult = openResultDriver(searchQuery, exactWindow);
  const searchAttempts = [];
  const rememberSearch = (result, queryType, fallbackReason = '') => {
    const evidence = result?.searchEvidence || {};
    searchAttempts.push({ search_query_type: queryType, fallback_reason: fallbackReason,
      rule_id: String(evidence.rule_id || result?.diagnostics?.rule_id || ''),
      ocr_observation: evidence.ocr_observation || null });
  };
  rememberSearch(inputResult, searchPlan.queryType, searchPlan.fallbackReason || '');
  let captureHandedOff = false;
  try {
  // A near-ID open (the one listed ID read a character or two off) proves nothing by
  // itself: the whole chat title must match right away, with no cut-title allowance.
  // On a mismatch the contact is searched by name, as for an ID that was not listed.
  let nearVerified = null;
  let nearMismatch = false;
  if (inputResult?.ok && inputResult.searchResultMode === "sectioned_wechat_id_near") {
    const nearCheck = conversationVerifier(customerName, { ...exactWindow, strictTitle: true });
    if (isWindowRefusal(nearCheck)) {
      discardTitleCapture(nearCheck?.titleCaptureFile);
      const reason = wechatWindowReason(nearCheck);
      return block(baseDir, "点击搜索结果 dry-run", clearConversationState(state, reason), reason, wechatWindowBlockText(reason),
        { safety_diagnostics: inputWindow(nearCheck) });
    }
    if (nearCheck?.ok) nearVerified = nearCheck;
    else {
      nearMismatch = true;
      nearVerified = nearCheck || { ok: false };
    }
  }
  const nameFallbackReason = nearMismatch ? "wechat_id_near_title_mismatch" : !inputResult?.ok && inputResult?.reason === "search_result_identity_unverified" ? "wechat_id_unverified" : "wechat_id_no_result";
  // A WeChat-ID search whose result could not be confirmed (field 2026-11-16..19: about 2,400 skips on
  // 10 computers) is also tried by name before the person is skipped; the opened chat title decides.
  const idUnverified = !inputResult?.ok && inputResult?.reason === "search_result_identity_unverified";
  if (((!inputResult?.ok && inputResult?.reason === "exact_search_result_not_found") || idUnverified || nearMismatch)
    && !["search-uia-group", "search-uia-title"].includes(inputResult?.rule_id)
    && searchPlan.queryType === "wechat_id"
    && searchPlan.fallbackQuery && searchPlan.fallbackQuery !== searchQuery) {
    discardSearchCapture(inputResult);
    discardTitleCapture(nearVerified?.titleCaptureFile);
    nearVerified = null;
    inputResult = openResultDriver(searchPlan.fallbackQuery, {
      ...exactWindow,
      searchIdentity: { query: searchPlan.fallbackQuery, expectedName: customerName },
      searchQueryType: "name_fallback",
      searchFallbackReason: nameFallbackReason,
      searchFallbackRuleId: SEARCH_FALLBACK_RULES.noResult
    });
    rememberSearch(inputResult, 'name_fallback', nameFallbackReason);
    if (inputResult) {
      inputResult.searchQueryType = 'name_fallback';
      inputResult.searchFallbackReason = nameFallbackReason;
    }
  }
  const segment = nameSegment(customerName);
  if (!inputResult?.ok && inputResult?.reason === "exact_search_result_not_found" && !windowContext.visionPoint
    && inputResult.searchQueryType !== "wechat_id" && segment && !["search-uia-group", "search-uia-title"].includes(inputResult?.rule_id)) {
    const whole = inputResult;
    const found = openResultDriver(segment, { ...exactWindow, searchIdentity: { query: segment, expectedName: customerName },
      searchQueryType: "name_fallback", searchFallbackReason: NAME_SEGMENT_REASON });
    rememberSearch(found, "name_fallback", NAME_SEGMENT_REASON);
    // Listed nobody either: the whole-name search stays the reported result.
    if (found?.ok || !["exact_search_result_not_found", "search_result_identity_unverified"].includes(String(found?.reason || ""))) {
      discardSearchCapture(whole);
      inputResult = found;
      if (inputResult) { inputResult.searchQueryType = "name_fallback"; inputResult.searchFallbackReason = NAME_SEGMENT_REASON; }
    } else discardSearchCapture(found);
  }
  if (inputResult) inputResult.searchEvidence = { ...(inputResult.searchEvidence || {}),
    search_query_type: inputResult.searchQueryType || searchPlan.queryType,
    fallback_reason: inputResult.searchFallbackReason || searchPlan.fallbackReason || '', search_attempts: searchAttempts };
  if (inputResult?.ok) {
    inputResult.searchQueryType ||= searchPlan.queryType;
    inputResult.searchFallbackReason ||= searchPlan.fallbackReason || "";
    if (inputResult.searchEvidence) {
      inputResult.searchEvidence.search_query_type = inputResult.searchQueryType;
      inputResult.searchEvidence.fallback_reason = inputResult.searchFallbackReason;
    }
  }
  const openResultMs = Date.now() - openStartedAt;
  if (!inputResult.ok) {
    const reason = wechatWindowReason(inputResult);
    const failedState = clearConversationState(state, reason, {
      search_query: String(inputResult?.searchQuery || searchQuery),
      search_query_type: String(inputResult?.searchQueryType || searchPlan.queryType),
      search_fallback_reason: String(inputResult?.searchFallbackReason || searchPlan.fallbackReason || ""),
      search_evidence: inputResult?.searchEvidence || {
        resolver_mode: reason === "wechat_id_name_conflict" ? "name_conflict" : "identity_unverified",
        search_query_type: String(inputResult?.searchQueryType || searchPlan.queryType),
        fallback_reason: String(inputResult?.searchFallbackReason || searchPlan.fallbackReason || ""),
        authorization_decision: "denied",
        rule_id: String(inputResult?.diagnostics?.rule_id || ""),
        evidence_summary: { query_present: Boolean(searchQuery), expected_name_present: Boolean(customerName), network_lookup_isolated: true, identity_match: false }
      }
    });
    const blocked = block(
      baseDir,
      "点击搜索结果 dry-run",
      failedState,
      reason,
      String(inputResult?.error || wechatWindowBlockText(reason)),
      {
        diagnostics: { ...inputResult?.searchEvidence, ...inputResult?.diagnostics },
        safety_diagnostics: inputResult?.safety_diagnostics || null,
        landing_recovered: inputResult?.landing_recovered === true,
        poisoned_candidate: inputResult?.poisoned_candidate || null
      }
    );
    captureHandedOff = Boolean(inputResult?.diagnostics?.search_capture_file
      && blocked?.diagnostics?.search_capture_file === inputResult.diagnostics.search_capture_file);
    return blocked;
  }

  if ((exactWindow.pid && Number(inputResult.pid) !== exactWindow.pid)
    || (exactWindow.hWnd && String(inputResult.hWnd || "") !== exactWindow.hWnd)) {
    const reason = "wechat_window_identity_mismatch";
    return block(baseDir, "click search result dry-run", clearConversationState(state, reason), reason, wechatWindowBlockText(reason));
  }

  // A chat opened by UI Automation had its title read as exactly this name already (uia_exact_name_unique), whichever
  // query found it.
  const uiaVerified = inputResult.searchResultMode === "uia_exact_name_unique"
    && inputResult.title === customerName
    && inputResult.exactSearchOpened === true
    && ["Weixin", "WeChat"].includes(inputResult.processName)
    && Boolean(inputResult.pid)
    && Boolean(inputResult.hWnd);
  const exactWechatIdSearch = uiaVerified || Boolean(wechatId)
    && searchQuery === wechatId
    && inputResult.exactSearchOpened === true
    && inputResult.searchQuery === searchQuery
    && isVerifiedWechatSearchResultMode(inputResult.searchResultMode)
    && ["Weixin", "WeChat"].includes(inputResult.processName)
    && Boolean(inputResult.pid)
    && Boolean(inputResult.hWnd);
  let titleReadMs = 0;
  let conversationVerifyMs = 0;
  let matchedTitle = "";
  let observedTitles = [];
  let verifiedConversation;
  if (exactWechatIdSearch) {
    verifiedConversation = {
      ok: true,
      title: customerName,
      processName: inputResult.processName,
      pid: inputResult.pid,
      hWnd: inputResult.hWnd,
      verificationMode: uiaVerified ? "conversation_title" : "exact_wechat_id_search"
    };
  } else {
    const titleReadStartedAt = Date.now();
    const titles = [
      inputResult.title,
      ...(exactWindow.pid && exactWindow.hWnd ? [] : titleReader())
    ].filter(Boolean);
    observedTitles = titles;
    titleReadMs = Date.now() - titleReadStartedAt;
    matchedTitle = titles.find((item) => item.includes(customerName)) || "";
    const verifyStartedAt = Date.now();
    verifiedConversation = matchedTitle
      ? {
          ok: true,
          title: matchedTitle,
          processName: inputResult.processName,
          pid: inputResult.pid,
          hWnd: inputResult.hWnd
        }
      : nearVerified || conversationVerifier(customerName, titleWindow);
    conversationVerifyMs = Date.now() - verifyStartedAt;
  }
  const timings = {
    open_result_ms: openResultMs,
    title_read_ms: titleReadMs,
    conversation_verify_ms: conversationVerifyMs,
    total_ms: Date.now() - operationStartedAt
  };
  if (!verifiedConversation.ok) {
    if (isWindowRefusal(verifiedConversation)) {
      discardTitleCapture(verifiedConversation.titleCaptureFile);
      const reason = wechatWindowReason(verifiedConversation);
      return block(baseDir, "点击搜索结果 dry-run", clearConversationState(state, reason), reason, wechatWindowBlockText(reason),
        { safety_diagnostics: inputWindow(verifiedConversation) });
    }
    const summary = (value) => ({ length: String(value || '').length,
      sha256_16: crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0,16) });
    const foldTitle = (value) => String(value || '').normalize('NFKC').replace(/[\p{P}\s]/gu, '');
    inputResult.searchEvidence.title_comparison = verifiedConversation.titleComparison || { expected: summary(customerName),
      titles: [...new Set([...observedTitles, verifiedConversation.title].filter(Boolean))].slice(0,10).map(title => ({
        ...summary(title), exact: title === customerName,
        punctuation_whitespace_width_only: title !== customerName && foldTitle(title) === foldTitle(customerName)
      })) };
    const reason = verifiedConversation.reason === "contact_unavailable" ? "contact_unavailable" : "search_result_not_opened";
    // The top strip of the window, kept for the AI title check (wechat_title_strip.cjs); the caller deletes it.
    const titleCapture = reason === "search_result_not_opened" ? String(verifiedConversation.titleCaptureFile || "") : "";
    if (!titleCapture) discardTitleCapture(verifiedConversation.titleCaptureFile);
    const nextState = clearConversationState(state, reason, {
      search_input_done: true,
      search_result_clicked: true,
      search_query: String(inputResult?.searchQuery || searchQuery),
      search_query_type: String(inputResult?.searchQueryType || searchPlan.queryType),
      search_fallback_reason: String(inputResult?.searchFallbackReason || searchPlan.fallbackReason || ""),
      search_evidence: inputResult?.searchEvidence || null,
      located_window_title: verifiedConversation.title ?? inputResult.title ?? ""
    });
    return block(
      baseDir,
      "点击搜索结果 dry-run",
      nextState,
      reason,
      reason === "contact_unavailable" ? "联系人已停用，自动跳过" : "已阻断：未打开匹配客户会话",
      { diagnostics: { ...inputResult.searchEvidence, ...(titleCapture ? { title_capture_file: titleCapture } : {}) } }
    );
  }
  if ((exactWindow.pid && Number(verifiedConversation.pid) !== exactWindow.pid)
    || (exactWindow.hWnd && String(verifiedConversation.hWnd || "") !== exactWindow.hWnd)) {
    const reason = "wechat_window_identity_mismatch";
    return block(baseDir, "点击搜索结果 dry-run", clearConversationState(state, reason), reason, wechatWindowBlockText(reason));
  }
  const title = matchedTitle || verifiedConversation.title || customerName;

  const nextState = openedConversationState({
    ...state,
    search_input_done: true,
    search_query: String(inputResult?.searchQuery || searchQuery),
    search_query_type: String(inputResult?.searchQueryType || searchPlan.queryType),
    search_fallback_reason: String(inputResult?.searchFallbackReason || searchPlan.fallbackReason || ""),
    search_evidence: inputResult?.searchEvidence || null
  }, {
    title,
    mode: verifiedConversation.verificationMode || "conversation_title",
    pid: verifiedConversation.pid ?? inputResult.pid,
    hWnd: verifiedConversation.hWnd ?? inputResult.hWnd,
    processName: verifiedConversation.processName ?? inputResult.processName
  });
  saveState(baseDir, nextState);
  appendLog(baseDir, "点击搜索结果 dry-run", `已打开并验证：${title}`);
  timings.total_ms = Date.now() - operationStartedAt;
  return output(true, "click-search-result-dry-run", nextState, { baseDir, diagnostics: { timings } });
  } finally {
    if (!captureHandedOff) discardSearchCapture(inputResult);
  }
}

// The chat that the search click opened, verified (by its title, the exact 微信号 search or the AI
// title check), with everything after it reset.
function openedConversationState(state, { title, mode, pid, hWnd, processName, titleBand = null }) {
  return {
    ...state,
    search_result_clicked: true,
    conversation_located: true,
    conversation_verified: true,
    conversation_title: title,
    conversation_verification_mode: mode,
    // Where the AI-read title sits (vision_title only): the chat is fingerprinted there from now on.
    vision_title_band: mode === "vision_title" ? titleBand : null,
    conversation_token: "",
    conversation_title_mode: "",
    located_window_title: title,
    window_pid: Number(pid ?? 0),
    window_handle: String(hWnd ?? ""),
    window_process_name: String(processName ?? ""),
    send_gate_status: "pending",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: "search_result_opened",
    blocked_reason: ""
  };
}

function inputMessageDryRun(baseDir = __dirname, message = "", inputDriver = inputWechatMessageDraft, options = {}) {
  const operationStartedAt = Date.now();
  const state = loadState(baseDir);
  const draft = String(message ?? "").trim();

  if (!state.target_selected) {
    return block(baseDir, "消息输入 dry-run", state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  if (!state.conversation_verified) {
    return block(baseDir, "消息输入 dry-run", state, "conversation_not_verified", "已阻断：会话未验证");
  }

  if (!draft) {
    return block(baseDir, "消息输入 dry-run", state, "empty_message", "已阻断：触达内容为空");
  }

  const inputStartedAt = Date.now();
  const inputResult = inputDriver(draft, {
    pid: state.window_pid,
    hWnd: state.window_handle,
    expectedConversation: state.selected_customer?.name,
    requireVisibleSendPoint: options.requireVisibleSendPoint === true
  });
  const timings = {
    input_driver_ms: Date.now() - inputStartedAt,
    total_ms: Date.now() - operationStartedAt,
    draft_attempts: Math.max(0, Number(inputResult.draftAttempts || 0))
  };
  if (inputResult.reason === "wechat_send_point_obscured") {
    return block(baseDir, "draft-preflight", state, inputResult.reason, "微信发送区域被遮挡，未写入草稿", {
      rule_id: inputResult.rule_id, frame_code: inputResult.frame_code, send_attempted: false, send_result: "not_attempted"
    });
  }
  if (!inputResult.ok || inputResult.draftVerified !== true) {
    const diagnostic = String(inputResult.draftCheck || inputResult.reason || "").trim();
    const safeDiagnostic = /^[a-z0-9_]+$/.test(diagnostic) ? diagnostic : "";
    const attempts = Number(inputResult.draftAttempts);
    const reason = safeDiagnostic
      ? `message_input_failed_${safeDiagnostic}${Number.isInteger(attempts) && attempts > 0 ? `_attempts_${attempts}` : ""}`
      : "message_input_failed";
    return block(baseDir, "消息输入 dry-run", state, reason, "已阻断：未能定位微信输入框", {
      send_attempted: false,
      send_result: "not_attempted",
      safety_diagnostics: inputResult?.safety_diagnostics || null
    });
  }
  const pointX = Number(inputResult.draftPoint?.xRatio);
  const pointY = Number(inputResult.draftPoint?.yRatio);
  const messageInputPoint = Number.isFinite(pointX) && Number.isFinite(pointY) && pointX > 0 && pointX < 1 && pointY > 0 && pointY < 1
    ? { xRatio: pointX, yRatio: pointY }
    : null;

  const nextState = {
    ...state,
    message_input_done: true,
    message_draft: draft,
    message_input_point: messageInputPoint,
    located_window_title: inputResult.title ?? state.located_window_title,
    send_gate_status: "pending",
    send_gate_reason: "",
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: "",
    post_send_verified: false,
    post_send_status: "not_checked",
    post_send_reason: "",
    message_bubble_verified: false,
    message_bubble_status: "not_checked",
    message_bubble_reason: "",
    last_result: "message_input_dry_run",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "消息输入 dry-run", "已输入草稿，未发送");
  timings.total_ms = Date.now() - operationStartedAt;
  return output(true, "input-message-dry-run", nextState, { baseDir, send_point_checked: inputResult.send_point_checked === true, diagnostics: { timings } });
}

function queueDryRun(
  baseDir = __dirname,
  customerIds = [],
  message = "",
  openResultDriver = openWechatSearchResult,
  inputDriver = inputWechatMessageDraft,
  titleReader = readWindowTitles,
  conversationVerifier = verifyWechatCurrentConversation,
  windowContext = {}
) {
  const state = loadState(baseDir);
  const ids = (Array.isArray(customerIds) ? customerIds : String(customerIds).split(","))
    .map((id) => String(id).trim())
    .filter(Boolean);
  const draft = String(message ?? "").trim();

  if (!state.calibrated) {
    return block(baseDir, "小批量 dry-run 队列", state, "not_calibrated", "已阻断：窗口未校准");
  }

  if (!ids.length) {
    return block(baseDir, "小批量 dry-run 队列", state, "queue_empty", "已阻断：未选择队列客户");
  }

  if (ids.length > 3) {
    return block(baseDir, "小批量 dry-run 队列", state, "queue_limit_exceeded", "已阻断：小批量 dry-run 最多 3 人");
  }

  if (!draft) {
    return block(baseDir, "小批量 dry-run 队列", state, "empty_message", "已阻断：触达内容为空");
  }

  const contacts = readContacts(baseDir);
  const customers = ids.map((id) => contacts.find((row) => row.id === id));
  if (customers.some((customer) => !customer)) {
    return block(baseDir, "小批量 dry-run 队列", state, "queue_customer_not_found", "已阻断：队列里有未找到的客户");
  }

  if (customers.some((customer) => customer.allowed === false)) {
    return block(baseDir, "小批量 dry-run 队列", state, "queue_customer_not_allowed", "已阻断：队列里有非白名单客户");
  }

  const exactWindow = {
    pid: Number(windowContext.pid),
    hWnd: String(windowContext.hWnd || "").trim(),
    minIdleMs: Number(windowContext.minIdleMs) || 0
  };
  if (!Number.isSafeInteger(exactWindow.pid) || exactWindow.pid <= 0 || !/^[1-9]\d*$/u.test(exactWindow.hWnd)
    || !isPreparedWechatRpaLayout(windowContext)) {
    return block(baseDir, "小批量 dry-run 队列", state, "wechat_window_identity_missing", "已阻断：队列执行缺少已最大化的微信窗口身份");
  }

  const results = [];
  let nextState = { ...state, queue_dry_run_passed: false, queue_dry_run_results: [] };

  for (const [index, customer] of customers.entries()) {
    const searchQuery = customerSearchQuery(customer);
    if (!searchQuery) {
      return block(baseDir, "小批量 dry-run 队列", state, "queue_customer_search_query_missing", "已阻断：队列里有客户缺少可搜索字段");
    }

    const openResult = openResultDriver(searchQuery, exactWindow);
    if (!openResult.ok) {
      const reason = wechatWindowReason(openResult);
      const blockedState = clearConversationState(nextState, reason, {
        selected_customer: customer,
        target_selected: true,
        queue_dry_run_count: ids.length,
        queue_dry_run_results: results
      });
      return block(baseDir, "小批量 dry-run 队列", blockedState, reason, reason === "wechat_login_required" ? `已阻断：第 ${index + 1} 位需要完成微信登录确认` : `已阻断：第 ${index + 1} 位未找到微信窗口`);
    }
    if (Number(openResult.pid) !== exactWindow.pid || String(openResult.hWnd || "") !== exactWindow.hWnd) {
      const reason = "wechat_window_identity_mismatch";
      return block(baseDir, "小批量 dry-run 队列", clearConversationState(nextState, reason), reason, wechatWindowBlockText(reason));
    }

    const titles = [openResult.title].filter(Boolean);
    const matchedTitle = titles.find((item) => item.includes(customer.name));
    const verifiedConversation = matchedTitle
      ? { ok: true, title: matchedTitle, pid: openResult.pid, hWnd: openResult.hWnd }
      : conversationVerifier(customer.name, exactWindow);
    if (!verifiedConversation.ok) {
      const blockedState = clearConversationState(nextState, "queue_conversation_not_verified", {
        selected_customer: customer,
        target_selected: true,
        search_input_done: true,
        search_result_clicked: true,
        search_query: searchQuery,
        located_window_title: openResult.title ?? "",
        queue_dry_run_count: ids.length,
        queue_dry_run_results: results
      });
      return block(baseDir, "小批量 dry-run 队列", blockedState, "queue_conversation_not_verified", `已阻断：第 ${index + 1} 位未打开匹配会话`);
    }
    if (Number(verifiedConversation.pid) !== exactWindow.pid || String(verifiedConversation.hWnd || "") !== exactWindow.hWnd) {
      const reason = "wechat_window_identity_mismatch";
      return block(baseDir, "小批量 dry-run 队列", clearConversationState(nextState, reason), reason, wechatWindowBlockText(reason));
    }

    const inputResult = inputDriver(draft, { ...exactWindow, expectedConversation: customer.name });
    if (!inputResult.ok || inputResult.draftVerified !== true) {
      const blockedState = {
        ...nextState,
        selected_customer: customer,
        target_selected: true,
        conversation_located: true,
        conversation_verified: true,
        conversation_title: matchedTitle ?? verifiedConversation.title ?? customer.name,
        located_window_title: inputResult.title ?? matchedTitle ?? verifiedConversation.title ?? customer.name,
        queue_dry_run_count: ids.length,
        queue_dry_run_results: results
      };
      return block(baseDir, "小批量 dry-run 队列", blockedState, "queue_message_input_failed", `已阻断：第 ${index + 1} 位未能输入草稿`);
    }

    results.push({ id: customer.id, name: customer.name, ok: true, result: "dry_run_passed" });
    nextState = {
      ...nextState,
      dry_run: true,
      target_selected: true,
      selected_customer: customer,
      conversation_located: true,
      conversation_verified: true,
      conversation_title: matchedTitle ?? verifiedConversation.title ?? customer.name,
      located_window_title: inputResult.title ?? matchedTitle ?? verifiedConversation.title ?? customer.name,
      search_input_done: true,
      search_result_clicked: true,
      search_query: searchQuery,
      message_input_done: true,
      message_draft: draft,
      send_gate_status: "dry_run_passed",
      send_gate_reason: "",
      real_send_armed: false,
      real_send_enabled: false,
      real_send_clicked: false,
      real_send_status: "not_sent",
      real_send_reason: "",
      post_send_verified: false,
      post_send_status: "pending",
      post_send_reason: "",
      message_bubble_verified: false,
      message_bubble_status: "not_checked",
      message_bubble_reason: "",
      queue_dry_run_count: ids.length,
      queue_dry_run_passed: true,
      queue_dry_run_results: results,
      last_result: "queue_dry_run_item_passed",
      blocked_reason: ""
    };
    saveState(baseDir, nextState);
    appendLog(baseDir, "小批量 dry-run 队列", `第 ${index + 1}/${ids.length} 位通过：${customer.name}`);
  }

  const finalState = {
    ...nextState,
    last_result: "queue_dry_run_passed",
    blocked_reason: ""
  };
  saveState(baseDir, finalState);
  appendLog(baseDir, "小批量 dry-run 队列", `已完成 ${results.length}/${ids.length}，未真实发送`);
  return output(true, "queue-dry-run", finalState, { baseDir, queue_results: results });
}


function verifySendResultDryRun(baseDir = __dirname, titleReader = readWindowTitles) {
  const state = loadState(baseDir);
  const customerName = String(state.selected_customer?.name ?? "").trim();

  if (state.send_gate_status !== "dry_run_passed") {
    return blockPostSend(baseDir, state, "send_gate_not_passed", "已阻断：发送门禁 dry-run 未通过");
  }

  if (!customerName) {
    return blockPostSend(baseDir, state, "no_whitelist_customer", "已阻断：未选择白名单客户");
  }

  const visibleTitles = titleReader().filter(Boolean);
  const titles = visibleTitles.length ? visibleTitles : [state.conversation_title, state.located_window_title].filter(Boolean);
  const exactIdDryRunSession = state.conversation_verified === true
    && state.search_result_clicked === true
    && state.message_input_done === true
    && state.conversation_verification_mode === "exact_wechat_id_search"
    && String(state.search_query ?? "").trim() === String(state.selected_customer?.wechatId ?? "").trim()
    && String(state.conversation_title ?? "").includes(customerName)
    && Number(state.window_pid) > 0
    && Boolean(String(state.window_handle ?? "").trim());
  if (!titles.some((item) => item.includes(customerName)) && !exactIdDryRunSession) {
    return blockPostSend(baseDir, state, "post_send_conversation_mismatch", "已阻断：发送后会话不匹配");
  }

  const nextState = {
    ...state,
    post_send_verified: true,
    post_send_status: "dry_run_verified",
    post_send_reason: "",
    last_result: "post_send_verified_dry_run",
    blocked_reason: ""
  };
  saveState(baseDir, nextState);
  appendLog(baseDir, "发送后验证 dry-run", "dry-run 验证通过：仍在目标会话，未验证真实消息气泡");
  return output(true, "verify-send-result-dry-run", nextState, { baseDir });
}

module.exports = {
  customerSearchPlan,
  nameSegment,
  searchableName,
  wechatWindowBlockText,
  calibrate,
  clickSearchResultDryRun,
  parseVisionPoint,
  openedConversationState,
  clearConversationState,
  clearCustomer,
  focusWechatWindowDryRun,
  inputMessageDryRun,
  locateConversation,
  loadState,
  openConversationDryRun,
  queueDryRun,
  readContacts,
  readLogs,
  searchConversationDryRun,
  selectCustomer,
  send,
  saveState,
  status,
  verifyConversation,
  verifySendResultDryRun,
  verifyWindowTitle,
  appendLog,
  block,
  blockMessageBubble,
  blockSendGate,
  output
};
