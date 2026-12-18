const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-file.cjs");

// Read-only browser DOM structural snapshot for failure capsules: strictly booleans,
// selector counts, viewport metrics, and an explicit UI-token allowlist (zero PII).
const UI_TOKENS = Object.freeze([
  "我知道了", "是否保存登录信息", "取消", "确定", "确认", "发布", "删除",
  "关注", "已关注", "回关", "立即登录", "扫码登录", "重新上传",
  "继续", "跳过", "关闭", "刷新", "验证", "登录", "仅自己可见"
]);

const DOM_PROBE_SCRIPT = `(() => {
  const shown = (el) => {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    try {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || Number(cs.opacity ?? 1) <= 0.05) return false;
    } catch {}
    return true;
  };
  const countSel = (sel) => {
    const all = [...document.querySelectorAll(sel)];
    return { total: all.length, visible: all.filter(shown).length };
  };
  const onScreen = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const bodyText = String(document.body ? document.body.innerText : "").slice(0, 4000);
  const verifyRe = /接收短信验证码|拖动滑块|完成验证|安全验证|身份验证|本人操作|扫码验证/;
  const loginRe = /扫码登录|登录后免费|验证码登录|手机号登录|立即登录|登录即可享受/;
  const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="modal" i],[class*="dialog" i],[class*="popup" i]')].filter(shown);
  const dialogHasVerify = dialogs.some((el) => { const t = el.innerText || ""; return t.length < 600 && verifyRe.test(t); });
  const centerVerify = (() => {
    let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    for (let up = 0; el && up < 8; up++, el = el.parentElement) {
      const t = el.innerText || "";
      if (t.length < 600 && verifyRe.test(t)) return true;
    }
    return false;
  })();
  const activeEls = [...document.querySelectorAll('[data-e2e="feed-active-video"]')];
  const selectors = {
    activeVideo: countSel('[data-e2e="feed-active-video"]'),
    commentIcon: countSel('[data-e2e="feed-comment-icon"]'),
    videoAvatar: countSel('[data-e2e="video-avatar"]'),
    searchInput: countSel('[data-e2e="searchbar-input"]'),
    commentItem: countSel('[data-e2e="comment-item"]'),
    followBtn: countSel('button[data-e2e="user-info-follow-btn"]'),
    ksCommentItem: countSel('.comment-list-item'),
    ksFollowBtn: countSel('.follow-btn'),
    fileInput: countSel('input[type="file"]'),
    xhsPublishBtn: countSel('xhs-publish-btn'),
    contentEditable: countSel('[contenteditable="true"]')
  };
  const tokens = ${JSON.stringify(UI_TOKENS)};
  const foundButtons = new Set();
  for (const el of document.querySelectorAll('button,[role="button"],a,[role="dialog"],[aria-modal="true"]')) {
    if (!shown(el)) continue;
    const raw = String(el.innerText || el.textContent || "").trim();
    if (!raw || raw.length > 40) continue;
    if (raw.includes("是否保存登录信息")) foundButtons.add("是否保存登录信息");
    if (tokens.includes(raw)) foundButtons.add(raw);
    if (foundButtons.size >= 12) break;
  }
  const hasVideoInput = [...document.querySelectorAll('input[type="file"]')].some((el) => /video|mp4/i.test(el.getAttribute("accept") || "") || shown(el));
  const hasPublishBtn = [...document.querySelectorAll('button,xhs-publish-btn,[role="button"]')].some((el) => shown(el) && /^(发布|发表)$/.test(String(el.innerText || el.textContent || "").trim()));
  let urlPath = "";
  try { urlPath = String(location.origin + location.pathname).slice(0, 160); } catch {}
  return {
    readyState: String(document.readyState || ""),
    viewport: { w: Number(innerWidth) || 0, h: Number(innerHeight) || 0 },
    urlPath,
    signals: {
      hasCaptchaIframe: [...document.querySelectorAll("iframe")].some((f) => {
        if (!/captcha|verify/i.test(f.src || "") || !shown(f) || !onScreen(f)) return false;
        const r = f.getBoundingClientRect();
        return r.width >= 40 && r.height >= 40;
      }),
      hasCaptchaClass: [...document.querySelectorAll('[class*="captcha" i],[id*="captcha" i],[class*="verify-" i]')].some((el) => {
        if (!shown(el) || !onScreen(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 40 && r.height >= 40;
      }),
      hasVerifyText: verifyRe.test(bodyText) || dialogHasVerify || centerVerify,
      hasDialog: dialogs.length > 0,
      hasLoginText: loginRe.test(bodyText),
      hasActiveVideo: activeEls.length > 0,
      activeVideoCount: activeEls.length,
      onScreenActiveVideo: activeEls.some(onScreen),
      hasCommentItems: selectors.commentItem.visible > 0 || selectors.ksCommentItem.visible > 0,
      commentItemCount: Math.max(selectors.commentItem.total, selectors.ksCommentItem.total),
      hasFollowBtn: selectors.followBtn.visible > 0 || selectors.ksFollowBtn.visible > 0,
      hasSearchInput: selectors.searchInput.visible > 0,
      hasVideoInput,
      hasPublishBtn,
      hasReuploadText: /重新上传/.test(bodyText),
      hasUploadingText: /上传中/.test(bodyText)
    },
    selectorCounts: selectors,
    activeButtons: [...foundButtons].slice(0, 12)
  };
})()`;

function missingExpectedSelector(module, step, signals, selectors) {
  const s = String(step || "").toLowerCase();
  if (module === "social_acquisition") {
    if (s === "like" && !signals.hasCommentItems) return "comment_item_missing";
    if (s === "follow" && !signals.hasFollowBtn) return "follow_button_missing";
  } else if (module === "social_nurture") {
    if (s === "search" && !signals.hasSearchInput) return "search_input_missing";
    if ((s === "comments" || s === "comment") && Number(selectors?.commentIcon?.visible || 0) === 0) return "comment_icon_missing";
    if ((s === "follows" || s === "follow") && Number(selectors?.videoAvatar?.visible || 0) === 0) return "video_avatar_missing";
  } else if (module === "social_publish" || module === "geo_publish") {
    if ((s === "upload" || s === "上传视频") && !signals.hasVideoInput) return "video_input_missing";
    if ((s === "fill" || s === "填写内容") && Number(selectors?.contentEditable?.visible || 0) === 0) return "editor_input_missing";
    if ((s === "click" || s === "点击发布") && !signals.hasPublishBtn && Number(selectors?.xhsPublishBtn?.visible || 0) === 0) return "publish_button_missing";
  }
  return "";
}

function classifySocialPageProbe({ module = "", platform = "", step = "", code = "", pageUrl = "", clicked = false, network = {}, notices = [], probe = null } = {}) {
  const signals = probe?.signals || {};
  const selectors = probe?.selectorCounts || {};
  const buttons = Array.isArray(probe?.activeButtons) ? probe.activeButtons : [];
  const url = String(pageUrl || probe?.urlPath || "");
  const codeText = String(code || "");
  const noticeText = Array.isArray(notices) ? notices.join(" ") : "";

  if (signals.hasCaptchaIframe || signals.hasCaptchaClass || signals.hasVerifyText || /verify|captcha/i.test(codeText) || /验证|滑块/.test(noticeText)) {
    return { cause: "verification_blocked", confidence: "high", signals: { hasCaptchaIframe: Boolean(signals.hasCaptchaIframe), hasCaptchaClass: Boolean(signals.hasCaptchaClass), hasVerifyText: Boolean(signals.hasVerifyText) } };
  }
  if (/login|passport/i.test(url) || (signals.hasLoginText && !signals.hasActiveVideo && !signals.hasVideoInput) || /login_required/i.test(codeText)) {
    return { cause: "login_required", confidence: "high", signals: { hasLoginText: Boolean(signals.hasLoginText), urlLogin: /login|passport/i.test(url) } };
  }
  if (buttons.includes("我知道了") || buttons.includes("是否保存登录信息")) {
    return { cause: "overlay_prompt_blocking", confidence: "high", signals: { activeButtons: buttons.filter((b) => b === "我知道了" || b === "是否保存登录信息") } };
  }
  if (Array.isArray(network?.rejected) && network.rejected.length > 0) {
    return { cause: "network_rejected", confidence: "high", signals: { rejectedCount: network.rejected.length } };
  }
  if (Array.isArray(network?.failed) && network.failed.length > 0) {
    return { cause: "network_failed", confidence: "high", signals: { failedCount: network.failed.length } };
  }
  if (probe?.readyState && probe.readyState !== "complete") {
    return { cause: "page_not_ready", confidence: "medium", signals: { readyState: probe.readyState } };
  }
  if (module === "social_nurture" && ["watch", "likes", "comments", "follows", "favorites", "like", "comment", "follow"].includes(String(step || "")) && signals.onScreenActiveVideo === false) {
    return { cause: "player_closed_or_missing", confidence: "high", signals: { activeVideoCount: Number(signals.activeVideoCount || 0), onScreenActiveVideo: false } };
  }
  if (module === "social_publish" && ["upload", "cover", "click", "上传视频", "设置封面", "点击发布"].includes(String(step || "")) && (signals.hasUploadingText || /upload_stalled|upload_timeout|upload_ignored/i.test(codeText))) {
    return { cause: "upload_stalled_or_processing", confidence: "high", signals: { hasUploadingText: Boolean(signals.hasUploadingText), hasReuploadText: Boolean(signals.hasReuploadText) } };
  }
  const missingSelector = missingExpectedSelector(module, step, signals, selectors);
  if (missingSelector) {
    return { cause: "selector_changed", confidence: "high", signals: { missingSelector, platform: String(platform || ""), step: String(step || "") } };
  }
  if (clicked === true || /unconfirmed|outcome_unknown/i.test(codeText)) {
    return { cause: "action_unconfirmed_after_click", confidence: "medium", signals: { clicked: Boolean(clicked) } };
  }
  return { cause: "unknown_page_state", confidence: "low", signals: { readyState: String(probe?.readyState || ""), hasDialog: Boolean(signals.hasDialog) } };
}

async function collectSocialPageProbe(page, _context = {}, { timeoutMs = 4000 } = {}) {
  if (!page || typeof page.evaluate !== "function") return null;
  let timer;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => page.evaluate(DOM_PROBE_SCRIPT)).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); })
    ]);
    if (!value || typeof value !== "object" || Array.isArray(value) || !value.signals || typeof value.signals !== "object") {
      return null;
    }
    return value;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function writeSocialDomProbeReport(evidenceDir, module, failure) {
  if (!evidenceDir || !failure?.domProbe || !module) return null;
  const mod = String(module).replace(/[^a-z0-9_]+/gi, "_").toLowerCase();
  const code = String(failure.code || "SOCIAL_UNEXPECTED").toLowerCase();
  const input = {
    module: mod,
    platform: String(failure.platform || ""),
    step: String(failure.step || ""),
    code,
    pageUrl: String(failure.pageUrl || "").replace(/[?#].*$/, "").slice(0, 160),
    clicked: Boolean(failure.clicked),
    network: {
      failed: Array.isArray(failure.network?.failed) ? failure.network.failed.slice(0, 20) : [],
      slow: Array.isArray(failure.network?.slow) ? failure.network.slow.slice(0, 20) : [],
      rejected: Array.isArray(failure.network?.rejected) ? failure.network.rejected.slice(0, 20) : []
    },
    notices: Array.isArray(failure.notices) ? failure.notices.slice(0, 3).map((n) => String(n).slice(0, 40)) : [],
    probe: failure.domProbe
  };
  const result = classifySocialPageProbe(input);
  const reportsDir = path.join(path.dirname(evidenceDir), "failure-reports");
  const file = path.join(reportsDir, `${mod.replace(/_/g, "-")}-dom-probe.json`);
  try {
    fs.mkdirSync(reportsDir, { recursive: true });
    writeJsonAtomic(file, {
      v: 1,
      ts: new Date().toISOString(),
      module: mod,
      code,
      fn: "classifySocialPageProbe",
      ...input,
      result
    });
    return { file, result };
  } catch {
    return null;
  }
}

module.exports = {
  UI_TOKENS,
  DOM_PROBE_SCRIPT,
  classifySocialPageProbe,
  collectSocialPageProbe,
  writeSocialDomProbeReport
};
