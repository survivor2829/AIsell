"use strict";

// Only Win32 class and process identifiers. Never accept paths, titles or account-like suffixes.
function windowToken(value) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_.:-]{0,63}$/iu.test(value)
    || /^\d+$|sk-|ak-|ltai|wxid|ghp_|token|secret|password|\d{7,}|[a-f0-9]{16,}/iu.test(value)) return "";
  return value;
}

const SAFE_INPUT_PHASES = new Set([
  "preflight", "prepare_wechat_window", "click_search_result", "before_search_result_click",
  "search_quiet_check", "search_focus", "search_select_all", "search_query_input",
  "search_observation", "before_search_result_press", "search_landing", "search_result_enter", "pre_input", "after_input_click",
  "typing", "after_paste", "copy_probe", "clipboard_check"
]);

function foregroundEvidence(value) {
  const result = {};
  const phase = value?.input_phase ?? value?.phase;
  if (SAFE_INPUT_PHASES.has(phase)) result.input_phase = phase;
  for (const target of ["foreground", "hit"]) {
    for (const suffix of ["process", "class"]) {
      const key = target + "_" + suffix;
      const token = windowToken(value?.[key]);
      if (token) result[key] = token;
    }
    const key = target + "_external";
    if (typeof value?.[key] === "boolean") result[key] = value[key];
  }
  if (["uia_value", "unicode", "keyboard"].includes(value?.search_mode)) result.search_mode = value.search_mode;
  return result;
}

function inputWindow(value) {
  return foregroundEvidence(value?.safety_diagnostics || value?.proofDiagnostics || value?.send_diagnostics
    || value?.state?.send_diagnostics || value);
}

function isWindowRefusal(value) {
  const code = value?.blocked_reason || value?.reason || value?.code || value?.state?.blocked_reason;
  return /(?:^|_)(?:not_foreground|target_changed|foreground_obstructed)(?:$|_)/u.test(code || "") || Boolean(blockingWindow(value));
}

function blockingWindow(value) {
  const safe = inputWindow(value);
  for (const target of ["foreground", "hit"]) {
    const process = safe[target + "_process"];
    if (safe[target + "_external"] === true || (safe[target + "_external"] == null
      && process && !/^(?:weixin|wechat)(?:\.exe)?$/iu.test(process))) {
      return { process: process || "", className: safe[target + "_class"] || "" };
    }
  }
  return null;
}

function foregroundPauseText(value) {
  const blocker = blockingWindow(value);
  return blocker ? (blocker.process || "其他程序") + " 挡住了微信，任务已暂停。请关闭遮挡窗口后点「启动程序」继续。" : "";
}

// The covering program in words a customer knows ("explorer" is the desktop, a folder or the taskbar).
// Empty when it has no plain name: the caller then says "其他窗口".
const WINDOW_NAMES = [
  [/^explorer$/u, "文件夹或桌面"], [/^(chrome|msedge|firefox|360se|360chrome|qqbrowser)/u, "浏览器"],
  [/^(wps|et|wpp|winword|excel|powerpnt)$/u, "办公文档"], [/^(360|zhudongfangyu|huorong|hips|qqpc)/u, "安全软件"],
  [/^(sogou|sgim|sgtool|qqpinyin|qqpy|baidupinyin|baiduime|textinputhost)/u, "输入法"],
  [/^(dingtalk|feishu|lark|wxwork)/u, "办公聊天软件"], [/^qq$/u, "QQ"]
];
function blockerName(value) {
  const process = String(blockingWindow(value)?.process || "").replace(/\.exe$/iu, "").toLowerCase();
  return WINDOW_NAMES.find(([pattern]) => pattern.test(process))?.[1] || "";
}

module.exports = { blockerName, isWindowRefusal, inputWindow, windowToken, foregroundEvidence, blockingWindow, foregroundPauseText };
