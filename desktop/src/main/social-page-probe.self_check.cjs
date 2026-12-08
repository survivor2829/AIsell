"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  DOM_PROBE_SCRIPT,
  classifySocialPageProbe,
  collectSocialPageProbe,
  writeSocialDomProbeReport
} = require("./social-page-probe.cjs");
const { collectReports } = require("./flight-recorder.cjs");

function baseProbe(overrides = {}) {
  const baseSignals = {
    hasCaptchaIframe: false,
    hasCaptchaClass: false,
    hasVerifyText: false,
    hasDialog: false,
    hasLoginText: false,
    hasActiveVideo: true,
    activeVideoCount: 1,
    onScreenActiveVideo: true,
    hasCommentItems: true,
    commentItemCount: 3,
    hasFollowBtn: true,
    hasSearchInput: true,
    hasVideoInput: true,
    hasPublishBtn: true,
    hasReuploadText: false,
    hasUploadingText: false
  };
  const baseSelectors = {
    activeVideo: { total: 1, visible: 1 },
    commentIcon: { total: 1, visible: 1 },
    videoAvatar: { total: 1, visible: 1 },
    searchInput: { total: 1, visible: 1 },
    commentItem: { total: 3, visible: 3 },
    followBtn: { total: 1, visible: 1 },
    ksCommentItem: { total: 0, visible: 0 },
    ksFollowBtn: { total: 0, visible: 0 },
    fileInput: { total: 1, visible: 1 },
    xhsPublishBtn: { total: 0, visible: 0 },
    contentEditable: { total: 1, visible: 1 }
  };
  return {
    readyState: "complete",
    viewport: { w: 1280, h: 720 },
    urlPath: "https://www.douyin.com/video/7300000000000000001",
    signals: { ...baseSignals, ...(overrides.signals || {}) },
    selectorCounts: { ...baseSelectors, ...(overrides.selectorCounts || {}) },
    activeButtons: overrides.activeButtons || [],
    ...(overrides.readyState ? { readyState: overrides.readyState } : {}),
    ...(overrides.urlPath !== undefined ? { urlPath: overrides.urlPath } : {})
  };
}

// 1. Offline classifier covers every major browser failure class deterministically.
assert.equal(classifySocialPageProbe({ module: "social_nurture", step: "watch", probe: baseProbe({ signals: { hasCaptchaIframe: true } }) }).cause, "verification_blocked");
assert.equal(classifySocialPageProbe({ module: "social_publish", step: "upload", pageUrl: "https://creator.douyin.com/login.html", probe: baseProbe({ signals: { hasLoginText: true, hasActiveVideo: false, hasVideoInput: false } }) }).cause, "login_required");
assert.equal(classifySocialPageProbe({ module: "social_nurture", step: "likes", probe: baseProbe({ activeButtons: ["我知道了"] }) }).cause, "overlay_prompt_blocking");
assert.equal(classifySocialPageProbe({ module: "social_publish", step: "upload", network: { rejected: ["host:xhr:403"] }, probe: baseProbe() }).cause, "network_rejected");
assert.equal(classifySocialPageProbe({ module: "social_publish", step: "upload", network: { failed: ["host:xhr:net::ERR_FAILED"] }, probe: baseProbe() }).cause, "network_failed");
assert.equal(classifySocialPageProbe({ module: "social_acquisition", step: "like", probe: baseProbe({ readyState: "loading" }) }).cause, "page_not_ready");
assert.equal(classifySocialPageProbe({ module: "social_nurture", step: "watch", probe: baseProbe({ signals: { onScreenActiveVideo: false, activeVideoCount: 1 } }) }).cause, "player_closed_or_missing");
assert.equal(classifySocialPageProbe({ module: "social_publish", step: "upload", code: "social_upload_stalled", probe: baseProbe({ signals: { hasUploadingText: true } }) }).cause, "upload_stalled_or_processing");
assert.equal(classifySocialPageProbe({ module: "social_acquisition", step: "like", probe: baseProbe({ signals: { hasCommentItems: false, commentItemCount: 0 } }) }).cause, "selector_changed");
assert.equal(classifySocialPageProbe({ module: "social_acquisition", step: "follow", probe: baseProbe({ signals: { hasFollowBtn: false } }) }).cause, "selector_changed");
assert.equal(classifySocialPageProbe({ module: "social_acquisition", step: "like", clicked: true, code: "acquire_action_outcome_unknown", probe: baseProbe() }).cause, "action_unconfirmed_after_click");
assert.equal(classifySocialPageProbe({ module: "social_nurture", step: "other", probe: baseProbe() }).cause, "unknown_page_state");

// 2. DOM_PROBE_SCRIPT zero-PII evaluation against a simulated DOM with query secrets, customer names and phones.
{
  const makeEl = (text, opts = {}) => ({
    innerText: text,
    textContent: text,
    src: opts.src || "",
    getClientRects: () => (opts.hidden ? [] : [{ width: 100, height: 30 }]),
    getBoundingClientRect: () => ({ width: 100, height: 30, top: 10, left: 10, right: 110, bottom: 40 }),
    getAttribute: (k) => opts.attrs?.[k] || "",
    parentElement: null
  });
  const doc = {
    readyState: "complete",
    body: { innerText: "买家张三 13800138000 我想买洗地机" },
    elementFromPoint: () => null,
    querySelectorAll(sel) {
      if (sel.includes("button")) {
        return [makeEl("张三 13800138000"), makeEl("我知道了"), makeEl("关注")];
      }
      if (sel.includes("comment-item")) return [makeEl("买家张三 13800138000")];
      return [];
    }
  };
  const out = new Function("document", "location", "innerWidth", "innerHeight", "window", `return ${DOM_PROBE_SCRIPT}`)(
    doc,
    { origin: "https://www.douyin.com", pathname: "/video/7300001", search: "?token=sk-secret123&phone=13800138000", hash: "#priv" },
    1280,
    720,
    {}
  );
  const json = JSON.stringify(out);
  assert.ok(!json.includes("13800138000"), "customer phone must never enter dom probe");
  assert.ok(!json.includes("张三"), "customer name must never enter dom probe");
  assert.ok(!json.includes("sk-secret123"), "query tokens must never enter dom probe");
  assert.equal(out.urlPath, "https://www.douyin.com/video/7300001");
  assert.deepEqual(out.activeButtons, ["我知道了", "关注"]);
}

// 3. collectSocialPageProbe safely returns null on non-object/failing mocks, and writeSocialDomProbeReport attaches only to its own module.
(async () => {
  assert.equal(await collectSocialPageProbe(null), null);
  assert.equal(await collectSocialPageProbe({ evaluate: async () => "plain text mock" }), null);
  assert.equal(await collectSocialPageProbe({ evaluate: async () => { throw new Error("closed"); } }), null);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-dom-probe-"));
  try {
    const evidenceDir = path.join(root, "failure-evidence");
    const saved = writeSocialDomProbeReport(evidenceDir, "social_acquisition", {
      platform: "douyin",
      code: "ACQUIRE_ACTION_FAILED",
      step: "like",
      pageUrl: "https://www.douyin.com/video/7300001?foo=bar",
      clicked: false,
      domProbe: baseProbe({ signals: { hasCommentItems: false, commentItemCount: 0 } })
    });
    assert.ok(saved && fs.existsSync(saved.file));
    assert.equal(saved.result.cause, "selector_changed");
    assert.equal(collectReports(root, { module: "social_acquisition" }).map((r) => r.name).includes("report-social-acquisition-dom-probe.json"), true);
    assert.equal(collectReports(root, { module: "wechat_workflow" }).length, 0, "social probe never attaches to WeChat capsules");
    console.log("social-page-probe self-check passed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();
