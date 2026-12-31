const assert = require("node:assert/strict");
const { coverHtml, createGeoBrowserAdapter, sendDoubao, sendQuestion, readSaved, ENGINE_PAGES, GEO_ENGINES, GEO_CHANNELS, GEO_ACCOUNT_PLATFORMS, DRIVERS, DOUBAO, sameArticle, paragraphs } = require("./geo-publish-drivers.cjs");

// 文字比对：空白和编辑器插入的零宽字符不算差别；少一段、改一个字都算不一致。
const job = { title: "洗地机怎么选", body: "第一段。\n\n第二段。\n" };
assert.deepEqual(paragraphs(job.body), ["第一段。", "第二段。"]);
assert.ok(sameArticle({ title: "洗地机怎么选 ", body: "第一段。\n​第二段。" }, job));
assert.ok(sameArticle({ title: "洗地机怎么选", body: "第一段。\n\n第二段。\n\n\u200d" }, job), "百家号在正文末尾插入的零宽字符不算差别");
assert.ok(!sameArticle({ title: "洗地机怎么选", body: "第一段。" }, job), "少一段不算一致");
assert.ok(!sameArticle({ title: "别的标题", body: "第一段。第二段。" }, job));

// 富文本回读：头条 ProseMirror 会在插图下插入“请点击此处输入图片描述”或重排项目符号，正文一致时应放行，截断或少图仍拦截。
{
  const richJob = {
    title: "保洁公司做无人机外墙清洗，去哪学不踩坑",
    body: "核心结论：先看真机实操。",
    richPayload: {
      expectedPlainText: "核心结论：先看真机实操。\n一、培训怎么选\n• 必须有外墙真机实操课\n• 学会安全绳与风速评估",
      blocks: [
        { type: "p", text: "核心结论：先看真机实操。" },
        { type: "h2", text: "一、培训怎么选" },
        { type: "p", text: "• 必须有外墙真机实操课" },
        { type: "p", text: "• 学会安全绳与风速评估" }
      ],
      inlineImages: [{ file: "a.jpg" }]
    }
  };
  assert.ok(sameArticle({
    title: richJob.title,
    body: "核心结论：先看真机实操。\n请点击此处输入图片描述\n一、培训怎么选\n必须有外墙真机实操课\n学会安全绳与风速评估",
    imageCount: 1
  }, richJob), "ProseMirror 插入图片描述占位符或去掉项目符号仍应判定为内容一致");
  assert.ok(!sameArticle({
    title: richJob.title,
    body: "核心结论：先看真机实操。",
    imageCount: 1
  }, richJob), "正文被截断时仍应严格拦截");
  assert.ok(!sameArticle({
    title: richJob.title,
    body: "核心结论：先看真机实操。\n一、培训怎么选\n必须有外墙真机实操课\n学会安全绳与风速评估",
    imageCount: 0
  }, richJob), "内嵌插图数量不足时仍应拦截");
}
// pasteHtmlFragment：若插图后 ProseMirror 吞掉整段粘贴且仅多出图片描述占位符，应自动重设光标并兜底补打缺失段落且不重复已有段落。
(async () => {
  const { writeRichBody } = require("./geo-publish-drivers.cjs");
  let editorText = "已粘贴首段。";
  const inserted = [];
  const fakePage = {
    click: async () => true,
    call: async (_node, fn) => {
      if (fn.includes("ClipboardEvent")) {
        // 模拟头条插图后吞掉整段粘贴，只增加了“请点击此处输入图片描述”占位符。
        if (!editorText.includes("请点击此处输入图片描述")) editorText += "\n请点击此处输入图片描述";
      }
      return false;
    },
    valueOf: async () => editorText,
    send: async (method, params) => {
      if (method === "Input.insertText") {
        inserted.push(params.text);
        editorText += `\n${params.text}`;
      }
      return {};
    }
  };
  await writeRichBody(fakePage, { localName: "editor" }, {
    body: "兜底",
    richPayload: {
      blocks: [
        { type: "p", html: "<p>已粘贴首段。</p>", text: "已粘贴首段。", fallbackText: "已粘贴首段。" },
        { type: "p", html: "<p>想入行清洁无人机，第一步怎么走？</p>", text: "想入行清洁无人机，第一步怎么走？", fallbackText: "想入行清洁无人机，第一步怎么走？" }
      ]
    }
  });
  assert.ok(inserted.includes("想入行清洁无人机，第一步怎么走？"), "被吞掉的段落应自动兜底键入");
  assert.ok(!inserted.includes("已粘贴首段。"), "已存在的段落不得重复键入");
})();

// 只开放真实发布确认过的渠道：开放的必须有驱动。
for (const channel of GEO_CHANNELS) if (channel.available) assert.ok(DRIVERS[channel.id], `${channel.name} 开放了却没有驱动`);
assert.ok(DRIVERS.zhihu.published("https://zhuanlan.zhihu.com/p/123?utm=1").url === "https://zhuanlan.zhihu.com/p/123");
assert.equal(DRIVERS.zhihu.published("https://zhuanlan.zhihu.com/write"), null, "还在写文章页不算发出");
assert.equal(DRIVERS.zhihu.published("https://zhuanlan.zhihu.com/p/2100538030733911727/edit"), null, "自动保存的草稿页不算发出");

// 知乎作品列表（2026-12-02 真实账号上读到的）：标题下一行是「发布于 MM-DD」。
{
  const zh = DRIVERS.zhihu, clicked = { title: "洗地机怎么选", clickedAtMs: new Date(2026, 10, 26, 9, 41).getTime() };
  assert.equal(zh.listed("共 3 条内容\n洗地机怎么选\n发布于 11-26\n正文摘要", clicked).status, "public");
  assert.equal(zh.listed("洗地机怎么选\n发布于 11-09", clicked), null, "同名旧文章不算");
  assert.equal(zh.listed("洗地机怎么选购指南\n发布于 11-26", clicked), null, "标题要整行相同");
  assert.equal(zh.listed("洗地机怎么选\n审核中", clicked).status, "reviewing");
  assert.equal(zh.listed("共 2 条内容\n别的文章\n发布于 11-26", clicked), null);
  assert.equal(zh.listed("洗地机怎么选\n发布于 01-02", { ...clicked, clickedAtMs: new Date(2026, 11, 31, 22).getTime() }).status, "public", "12-31 点的、列表写 01-02 是第二年");
  assert.ok(zh.listReady.test("共 3 条内容") && !zh.listReady.test("加载中"));
  assert.equal(zh.listed("洗地机怎么选\n发布于 12-20", clicked), null, "隔了几周的同名文章是另一次发的");
  assert.equal(zh.listed("洗地机怎么选\n发布于 14:30", clicked).status, "unclear", "读不懂的日期不算没有");
  assert.ok(zh.covers("共 9 条内容\n别的\n发布于 11-20", clicked) && !zh.covers("共 9 条内容\n别的\n发布于 11-27", clicked), "列表翻没翻到点发布那天");
}
// 头条：过后再查，审核没通过也是结果；「审核未通过」不能当成审核中。
{
  const tt = DRIVERS.toutiao, clicked = { title: "洗地机怎么选", clickedAtMs: new Date(2026, 10, 1, 21, 52).getTime() };
  assert.equal(tt.listed("洗地机怎么选\n11-01 21:52\n审核未通过", clicked).status, "failed");
  assert.equal(tt.published(tt.listUrl, "洗地机怎么选\n11-01 21:52\n审核未通过", clicked), null, "没通过不算审核中");
  assert.equal(tt.listed("洗地机怎么选\n11-01 21:52\n已发布", clicked).status, "public");
  assert.equal(tt.listed("洗地机怎么选\n11-01 21:52\n审核中", clicked).status, "reviewing");
  assert.equal(tt.listed("洗地机怎么选\n10-30 09:00\n审核未通过", clicked), null, "同名旧文章没通过不算这篇");
  assert.equal(tt.listed("洗地机怎么选\n11-01 21:52\n审核未通过", clicked).confirmed, true, "列表上的没通过是确定的结果");
  assert.equal(tt.listed("洗地机怎么选\n11-01 23:30\n已发布", clicked), null, "点发布一个多小时后才出现的同名文章是别的记录");
  assert.equal(tt.listed("洗地机怎么选\n11-01 21:59\n已发布\n洗地机怎么选\n11-01 21:52\n审核中", clicked).status, "reviewing", "两篇同名，取离点击最近的那篇");
  assert.equal(tt.listed("洗地机怎么选\n11-01 21:52\n定时发布", clicked).status, "unclear", "看不懂的状态不当成结果");
  assert.equal(tt.listed("洗地机怎么选\n01-01 00:02\n已发布", { title: "洗地机怎么选", clickedAtMs: new Date(2026, 11, 31, 23, 58).getTime() }).status, "public", "12-31 点的、列表写 01-01 是第二年");
  assert.ok(tt.covers("共 9 条内容\n别的\n11-01 20:00\n已发布", clicked) && !tt.covers("共 9 条内容\n别的\n11-01 22:30\n已发布", clicked), "列表翻没翻到点发布那时候");
}
// 头条：到了作品列表还不够，要看到这篇文章和它的状态。
{
  const tt = DRIVERS.toutiao, wanted = { title: "洗地机怎么选" }, list = "https://mp.toutiao.com/profile_v4/graphic/articles";
  const clicked = { ...wanted, clickedAtMs: new Date(2026, 10, 1, 21, 52).getTime() };
  assert.equal(tt.published(list, "共 1 条内容\n别的文章\n11-01 21:52\n已发布", clicked), null, "列表里没有这篇不算发出");
  assert.equal(tt.published(list, "洗地机怎么选\n11-01 21:52\n已发布\n首发", clicked).status, "public");
  assert.equal(tt.published(list, "洗地机怎么选\n11-01 21:52\n审核中", clicked).status, "reviewing");
  assert.equal(tt.published("https://mp.toutiao.com/profile_v4/graphic/publish", "洗地机怎么选\n11-01 21:52\n已发布", clicked), null, "还在写文章页不算发出");
  // 下一行才是别的文章的「已发布」：不能算到这篇头上。
  assert.equal(tt.published(list, "洗地机怎么选\n11-01 21:52\n审核中\n别的文章\n10-30 09:00\n已发布", clicked).status, "reviewing");
  assert.equal(tt.published(list, "洗地机怎么选\n11-01 21:52\n未通过\n别的文章\n10-30 09:00\n已发布", clicked), null, "未通过不算发出");
  // 同名的旧文章：时间早于这次点击，不算这次发出。
  assert.equal(tt.published(list, "洗地机怎么选\n10-30 09:00\n已发布", clicked), null, "同名旧文章不算");
  // 标题只是别的文章标题的一部分：不算。
  assert.equal(tt.published(list, "洗地机怎么选购指南\n11-01 21:52\n已发布", clicked), null, "标题要整行相同");
  assert.ok(GEO_CHANNELS.find((channel) => channel.id === "toutiao").titleLimit === 30);
  // 搜狐号、百家号：已提交后直接进审核中/已发布，后台自动轮询作品列表，不再要用户手动点“平台已发出”。
  for (const id of ["sohu", "baijiahao"]) {
    const channel = GEO_CHANNELS.find((item) => item.id === id), driver = DRIVERS[id];
    assert.ok(channel.available && !channel.trial, `${id} 开放，不再标试用（用户 2026-11-02）`);
    assert.ok(GEO_ACCOUNT_PLATFORMS[id]?.loginCookies.length, `${id} 可以登录`);
    const lists = id === "sohu" ? "https://mp.sohu.com/mpfe/v4/contentManagement/news/list" : "https://baijiahao.baidu.com/builder/rc/content";
    assert.equal(driver.published(lists, "别的文章\n已发布", { title: "这篇" }), null, "列表里没有这篇不算");
    assert.equal(driver.published(lists, "这篇的后续\n已发布", { title: "这篇" }), null, "标题要整行相同");
    assert.equal(driver.published(lists, "这篇\n已发布", { title: "这篇" }).status, "public", "列表里显示已发布应直接标为 public");
    assert.equal(driver.published(lists, "这篇\n正在审核中", { title: "这篇" }).status, "reviewing", "列表里显示审核中应标为 reviewing");
    assert.deepEqual(driver.published(lists, "这篇\n审核未通过", { title: "这篇" }).status, "failed", "列表里显示审核未通过应标为 failed");
    assert.equal(driver.published(lists, "这篇\n审核未通过", { title: "这篇" }).confirmed, true);
    assert.equal(driver.published(lists, "旧文章\n正在审核中", { title: "这篇" }), null, "别的文章的审核状态不能算到这篇头上");
    assert.equal(driver.published(driver.editorUrl, "这篇", { title: "这篇" }), null, "还在写文章页不算");
  }
  // 搜狐号没实名时，发文地址会跳回首页（2026-11-02 真实账号上看到的）：说清楚原因，不当成页面改版。
  assert.match(DRIVERS.sohu.blocked("https://mp.sohu.com/mpfe/v4/contentManagement/first/page", "实名认证可解锁发布文章"), /实名认证/);
  assert.equal(DRIVERS.sohu.blocked(DRIVERS.sohu.editorUrl, "请先实名认证的提示 标题"), "", "已经在写文章页就不算被挡");
  assert.match(DRIVERS.sohu.blocked(DRIVERS.sohu.editorUrl, "账号已被平台禁言，暂无法发布文章"), /禁言/);
  assert.match(DRIVERS.sohu.blocked(DRIVERS.sohu.editorUrl, "账号今日发布额度已用完"), /额度/);
  assert.match(DRIVERS.sohu.blocked(DRIVERS.sohu.editorUrl, "仅支持发布动态"), /动态/);
  // 2026-11-09 真实账号：打开发文页直接显示账号未通过审核。说清楚原因，不说成找不到输入框。
  assert.match(DRIVERS.sohu.blocked(DRIVERS.sohu.editorUrl, "您的搜狐号未通过审核"), /没有通过平台审核/);
  assert.match(DRIVERS.sohu.blocked("https://mp.sohu.com/mpfe/v4/contentManagement/first/page", "账号审核未通过"), /没有通过平台审核/);
  assert.equal(DRIVERS.sohu.blocked("https://mp.sohu.com/mpfe/v4/contentManagement/news/list", "洗地机怎么选\n审核未通过\n别的文章\n已发布"), "", "列表里某篇文章没过审，不算账号没过审");
  assert.equal(DRIVERS.sohu.blocked("https://mp.sohu.com/mpfe/v4/contentManagement/first/page", "实名认证\n已认证\n发布内容"), "", "菜单里有这几个字不算没实名");
  assert.ok(!DRIVERS.sohu.holdText.test("为了账号安全，请不要泄露密码"), "常驻提示不算验证");
  assert.ok(DRIVERS.sohu.holdText.test("为了账号安全，需要短信验证") && DRIVERS.baijiahao.holdText.test("百度安全验证"));
  assert.ok(DRIVERS.sohu.confirmButton.includes("确认发布") && DRIVERS.baijiahao.confirmButton.includes("确认发布"), "点发布后还有一步确认");
  assert.equal(DRIVERS.baijiahao.published("https://baijiahao.baidu.com/builder/rc/success", "提交成功，正在审核中", { title: "这篇" }).status, "reviewing");
  // 搜狐通行证的 Cookie 不算登录了搜狐号：要等网站自己的登录凭据（2026-11-02 实测）。
  assert.deepEqual(DRIVERS.sohu.loginCookies, ["umab_access_token"]);
  // 百家号的编辑地址会跳回首页，要从首页入口进。
  assert.equal(typeof DRIVERS.baijiahao.enter, "function");
  assert.equal(DRIVERS.baijiahao.published("https://baijiahao.baidu.com/builder/rc/edit", "这篇", { title: "这篇" }), null, "还在编辑页不算");
  assert.ok(DRIVERS.baijiahao.publishButton.includes("publish-btn"));
  // 搜狐号的发布按钮是列表项，内容没填好时带 disable-button。
  assert.ok(DRIVERS.sohu.publishButton.includes(":not(.disable-button)"));
  // 百家号必须有封面：封面用标题生成，标题里的符号不能变成网页代码。
  assert.ok(DRIVERS.baijiahao.needsCover);
  assert.ok(coverHtml("<img src=x>洗地机").includes("&#60;img src=x&#62;洗地机"));
}

// 假页面走一遍发布：内容对不上不点；按钮点不到不点；点了等不到确认是结果不明。
function world({ readBack, point = { x: 1, y: 2 }, urlAfter = "https://zhuanlan.zhihu.com/p/9", url = "https://zhuanlan.zhihu.com/write", shown = "", urlOnFail = null, fill = null, listPage = null } = {}) {
  const log = { clicks: 0, closed: 0, typed: [], before: 0, tabs: [] };
  let current = url;
  const node = { localName: "textarea", attributes: ["placeholder", "请输入标题"] };
  const page = {
    navigate: async () => {}, url: async () => current, find: async () => node, byClass: () => () => true,
    type: async (_node, text) => { log.typed.push(text); }, click: async () => true,
    send: async (method, params) => { if (method === "Input.insertText") log.typed.push(params.text); return method === "Page.captureScreenshot" ? { data: Buffer.from("png").toString("base64") } : {}; },
    valueOf: async () => "", front: async () => {},
    evaluate: async (expression) => expression.includes("elementFromPoint") ? point : expression.includes("captcha") ? false : expression.includes("document.body") ? shown : "",
    mouse: async () => { log.clicks++; current = urlAfter; }
  };
  const browser = { send: async (method, params) => { if (method === "Target.createTarget") { log.tabs.push(params.url); return { targetId: "t" }; } return method === "Target.attachToTarget" ? { sessionId: "s" } : {}; }, close: async () => { log.closed++; } };
  const fake = fill || (async (_page, wanted) => { log.typed.push(wanted.title); return { read: async () => readBack || { title: wanted.title, body: wanted.body } }; });
  DRIVERS.zhihu.fill = async (...args) => { try { return await fake(...args); } catch (error) { if (urlOnFail) current = urlOnFail; throw error; } };
  let pages = 0;
  return { log, adapter: createGeoBrowserAdapter({ launch: () => browser, executable: "chrome.exe", makePage: () => (pages++ > 0 && listPage) ? listPage : page }) };
}
const realFill = DRIVERS.toutiao.fill, realFillToutiao = (page) => realFill.call(DRIVERS.toutiao, page, { title: "标题", body: "正文" }), realZhihuFill = DRIVERS.zhihu.fill, realTimeout = global.setTimeout;
// 真实等待都很长；这里把等待压短，只测判断。
global.setTimeout = (fn, ms, ...rest) => realTimeout(fn, Math.min(ms, 1), ...rest);

(async () => {
  const input = { platform: "zhihu", profileDir: "p", title: "标题", body: "正文" };
  {
    // 点发布之前要先看有没有停下：停下了就不点。
    const w = world();
    await assert.rejects(w.adapter.publish({ ...input, shouldStop: () => true }), { code: "GEO_STOPPED" });
    assert.equal(w.log.clicks, 0, "停下后不点发布");
  }
  {
    const w = world();
    let before = 0;
    const result = await w.adapter.publish({ ...input, beforeClick: () => { before = w.log.clicks + 1; } });
    assert.equal(result.status, "public"); assert.equal(result.url, "https://zhuanlan.zhihu.com/p/9");
    assert.equal(before, 1, "点之前先记下"); assert.equal(w.log.clicks, 1); assert.equal(w.log.closed, 1, "浏览器关掉");
  }
  {
    const w = world({ readBack: { title: "标题", body: "被平台改过的正文" } });
    let before = 0;
    await assert.rejects(w.adapter.publish({ ...input, beforeClick: () => { before++; } }), { code: "GEO_FORM_MISMATCH" });
    assert.deepEqual([w.log.clicks, before, w.log.closed], [0, 0, 1], "内容不一致一次都不点");
  }
  {
    const w = world({ point: null });
    await assert.rejects(w.adapter.publish(input), { code: "GEO_FORM_CHANGED" });
    assert.equal(w.log.clicks, 0);
  }
  {
    const w = world({ url: "https://www.zhihu.com/signin?next=x" });
    await assert.rejects(w.adapter.publish(input), { code: "GEO_LOGIN_REQUIRED" });
    assert.equal(w.log.clicks, 0);
  }
  await assert.rejects(world().adapter.publish({ ...input, platform: "weibo" }), { code: "GEO_CHANNEL_UNAVAILABLE" });
  {
    // 点发布后才出现的文字验证：窗口切到前面并继续等，验证结束后才判断结果；页面读不出来不算验证结束。
    const { waitThroughVerify } = require("./geo-publish-drivers.cjs");
    let reads = 0, fronts = 0;
    const page = { front: async () => { fronts++; }, evaluate: async (expression) => { if (expression.includes("captcha")) return false; reads++; if (reads === 2) throw new Error("page is navigating"); return reads < 4 ? "为了账号安全，需要短信验证" : "列表页"; } };
    const result = await waitThroughVerify(page, async () => ({ doneAt: reads }), { ms: 1, hold: /需要短信验证/ });
    assert.equal(fronts, 1, "窗口切到前面一次"); assert.ok(result.doneAt >= 4, "验证还在时不算完成");
  }
  {
    // 百家号封面上传不成功：不碰发布按钮；生成的临时封面用完删掉。
    const fsCheck = require("node:fs");
    let coverPath = "";
    const realFillB = DRIVERS.baijiahao.fill;
    DRIVERS.baijiahao.fill = async (_page, job) => { coverPath = job.coverFile; assert.ok(fsCheck.existsSync(coverPath), "发布时封面文件在"); throw Object.assign(new Error("封面没传成功"), { code: "GEO_FORM_CHANGED" }); };
    const w = world({ url: "https://baijiahao.baidu.com/builder/rc/edit?type=news" });
    await assert.rejects(w.adapter.publish({ ...input, platform: "baijiahao" }), { code: "GEO_FORM_CHANGED" });
    assert.equal(w.log.clicks, 0, "封面失败不点发布"); assert.ok(coverPath && !fsCheck.existsSync(coverPath), "临时封面删掉");
    DRIVERS.baijiahao.fill = realFillB;
  }
  {
    // 头条：默认勾着的「发布得更多收益」要取消；取消不掉就不发。
    const fake = (stuck, missing = false) => { const log = { clicks: [], typed: 0 }; let ticked = true; const label = (text, cls) => ({ nodeType: 1, localName: "label", attributes: ["class", cls], children: [{ nodeType: 3, nodeValue: text }] });
      return { log, page: { evaluate: async () => undefined, type: async () => {}, click: async (node) => { log.clicks.push(node.children?.[0]?.nodeValue || "editor"); if (!stuck && node.children?.[0]?.nodeValue === "发布得更多收益") ticked = false; return true; }, send: async () => {}, call: async () => {}, valueOf: async () => "", byClass: () => (node) => node.localName === "editor",
        find: async (predicate) => [{ localName: "textarea", attributes: ["placeholder", "请输入文章标题"] }, { localName: "editor" }, label("无封面", "byte-radio"), ...(missing ? [] : [label("发布得更多收益", ticked ? "byte-checkbox byte-checkbox-checked" : "byte-checkbox")])].find((node) => predicate(node)) || null } }; };
    const ok = fake(false);
    await realFillToutiao(ok.page);
    assert.ok(ok.log.clicks.includes("发布得更多收益"), "默认勾选的要取消");
    const stuck = fake(true);
    await assert.rejects(realFillToutiao(stuck.page), { code: "GEO_FORM_CHANGED" }, "取消不掉就不发");
    await assert.rejects(realFillToutiao(fake(false, true).page), { code: "GEO_FORM_CHANGED" }, "找不到这个选项不能当成已取消");

    // 2026-12-18 实测：长图文/多图文章时头条会隐藏「发布得更多收益」，但底部「头条首发」「引用AI」等设置区正常存在 -> 应继续勾选「引用AI」并放行。
    const longLog = { clicks: [] };
    const labelNode = (text, cls) => ({ nodeType: 1, localName: "label", attributes: ["class", cls], children: [{ nodeType: 3, nodeValue: text }] });
    const longArticlePage = {
      evaluate: async () => undefined,
      type: async () => {},
      click: async (node) => { longLog.clicks.push(node.children?.[0]?.nodeValue || "editor"); return true; },
      send: async () => {},
      call: async () => {},
      valueOf: async () => "",
      byClass: () => (node) => node.localName === "editor",
      find: async (predicate) => [
        { localName: "textarea", attributes: ["placeholder", "请输入文章标题"] },
        { localName: "editor" },
        labelNode("无封面", "byte-radio"),
        labelNode("头条首发", "byte-checkbox"),
        labelNode("引用AI", "byte-checkbox")
      ].find((node) => predicate(node)) || null
    };
    await DRIVERS.toutiao.fill(longArticlePage, { title: "长图文", body: "正文", aiWritten: true });
    assert.ok(longLog.clicks.includes("引用AI"), "头条隐藏「发布得更多收益」但底部设置区存在时应正常勾选「引用AI」并完成填表");

    // 默认不传 aiWritten（或 aiWritten: false）时不得勾选「引用AI」，若草稿预勾选则应取消勾选。
    const noAiLog = { clicks: [] };
    const noAiPage = {
      evaluate: async () => undefined,
      type: async () => {},
      click: async (node) => { noAiLog.clicks.push(node.children?.[0]?.nodeValue || "editor"); return true; },
      send: async () => {},
      call: async () => {},
      valueOf: async () => "",
      byClass: () => (node) => node.localName === "editor",
      find: async (predicate) => [
        { localName: "textarea", attributes: ["placeholder", "请输入文章标题"] },
        { localName: "editor" },
        labelNode("无封面", "byte-radio"),
        labelNode("头条首发", "byte-checkbox"),
        labelNode("引用AI", "byte-checkbox byte-checkbox-checked")
      ].find((node) => predicate(node)) || null
    };
    await DRIVERS.toutiao.fill(noAiPage, { title: "长图文", body: "正文", aiWritten: false });
    assert.ok(noAiLog.clicks.includes("引用AI"), "aiWritten=false 时若草稿预勾选「引用AI」应主动取消勾选");

    // 2026-12-21 实测决策：exclusiveFirstPublish=true（【今日头条专稿】）必须自动开启「头条首发」并保留「发布得更多收益」。
    const fpClicks = [];
    let fpTicked = false;
    const fpPage = {
      evaluate: async () => undefined,
      type: async () => {},
      click: async (node) => {
        const label = node.children?.[0]?.nodeValue || "editor";
        fpClicks.push(label);
        if (label === "头条首发") fpTicked = true;
        return true;
      },
      send: async () => {},
      call: async () => {},
      valueOf: async () => "",
      byClass: () => (node) => node.localName === "editor",
      find: async (predicate) => [
        { localName: "textarea", attributes: ["placeholder", "请输入文章标题"] },
        { localName: "editor" },
        labelNode("无封面", "byte-radio"),
        labelNode("发布得更多收益", "byte-checkbox byte-checkbox-checked"),
        labelNode("头条首发", fpTicked ? "byte-checkbox byte-checkbox-checked" : "byte-checkbox")
      ].find((node) => predicate(node)) || null
    };
    await DRIVERS.toutiao.fill(fpPage, { title: "头条专稿", body: "正文", exclusiveFirstPublish: true });
    assert.ok(!fpClicks.includes("发布得更多收益"), "exclusiveFirstPublish=true 时不得取消已勾选的「发布得更多收益」");
    assert.ok(fpClicks.includes("头条首发"), "exclusiveFirstPublish=true 时应自动勾选未开启的「头条首发」");

    // 2026-12-27 现场胶囊：页面停在「手机预览 / 返回编辑 / 确认发布」遮罩时，fill 应穿透外层包装 div 点中真正的 <button>返回编辑</button>，且不误点「确认发布」或 .ProseMirror 正文。
    let previewOpen = true, wrapperClicks = 0, buttonClicks = 0, confirmClicks = 0, proseClicks = 0;
    const mkDomStub = () => {
      const proseSpan = { tag: "SPAN", textContent: "返回编辑", getClientRects: () => [1], closest: (s) => s.includes(".ProseMirror") ? {} : null, click: () => { proseClicks++; } };
      const innerSpan = { tag: "SPAN", textContent: " 返回编辑 ", getClientRects: () => [1], closest: null, click: () => {} };
      const backBtn = { tag: "BUTTON", textContent: " 返回编辑 ", getClientRects: () => [1], closest: (s) => s.includes("button") ? backBtn : null, click: () => { buttonClicks++; previewOpen = false; } };
      innerSpan.closest = (s) => s.includes(".ProseMirror") ? null : s.includes("button") ? backBtn : null;
      const wrapDiv = { tag: "DIV", textContent: " 返回编辑 ", getClientRects: () => [1], closest: () => null, click: () => { wrapperClicks++; } };
      const confirmBtn = { tag: "BUTTON", textContent: "确认发布", getClientRects: () => [1], closest: (s) => s.includes("button") ? confirmBtn : null, click: () => { confirmClicks++; } };
      return {
        querySelectorAll: (sel) => sel.startsWith("svg") ? [] : [proseSpan, ...(previewOpen ? [wrapDiv, backBtn, innerSpan, confirmBtn] : [])]
      };
    };
    const previewPage = {
      evaluate: async (expr) => {
        if (expr.includes("返回编辑")) new Function("document", expr)(mkDomStub());
      },
      type: async () => {},
      click: async () => true,
      send: async () => {},
      call: async () => {},
      valueOf: async () => "",
      byClass: () => (node) => node.localName === "editor",
      find: async (predicate) => previewOpen ? null : [
        { localName: "textarea", attributes: ["placeholder", "请输入文章标题"] },
        { localName: "editor" },
        labelNode("无封面", "byte-radio"),
        labelNode("头条首发", "byte-checkbox")
      ].find((node) => predicate(node)) || null
    };
    await DRIVERS.toutiao.fill(previewPage, { title: "退出预览测试", body: "正文", exclusiveFirstPublish: true });
    assert.equal(previewOpen, false, "头条停在手机预览弹窗时应自动点击返回编辑");
    assert.equal(buttonClicks, 1, "应精准点中内层 <button> 而非外层包装 div");
    assert.equal(wrapperClicks, 0, "不得被外层单子节点包装 div 截胡点击");
    assert.equal(confirmClicks, 0, "退出预览时绝不能触碰确认发布");
    assert.equal(proseClicks, 0, "填完正文后调用 dismiss 不得误点 .ProseMirror 内的同词文本");
  }
  {
    // 页面慢：输入框第三次看才出现，也能找到；一直不出现，找够次数后才放弃；停下了就不再等。
    const { findSoon } = require("./geo-publish-drivers.cjs");
    let looks = 0, between = 0;
    const slow = { find: async () => (++looks >= 3 ? { localName: "textarea" } : null) };
    assert.ok(await findSoon(slow, () => true, { between: () => { between++; } }));
    assert.deepEqual([looks, between], [3, 2], "每次重找前先关弹窗");
    looks = 0;
    const never = { find: async () => { looks++; return null; } };
    assert.equal(await findSoon(never, () => true, { tries: 4 }), null);
    assert.equal(looks, 5);
    await assert.rejects(findSoon(never, () => true, { shouldStop: () => true }), { code: "GEO_STOPPED" });
  }
  {
    // 平台自己的提示才留下；菜单里的短词不算。
    const { noticesOf } = require("./geo-publish-drivers.cjs");
    assert.deepEqual(noticesOf("首页\n实名认证\n发布内容\n请先完成实名认证后再发布文章\n" + "很长".repeat(30) + "审核"), ["请先完成实名认证后再发布文章"]);
    // 已经打进编辑器的正文是用户自己的话，不能当成平台提示。
    assert.deepEqual(noticesOf("通过ISO认证的洗地机更省心\n请先完成实名认证后再发布文章", { title: "洗地机", body: "第一段。\n通过ISO认证的洗地机更省心" }), ["请先完成实名认证后再发布文章"]);
    // 信息流热门卡片（带 #话题# 或 《书名》）不能污染报错提示。
    assert.deepEqual(noticesOf("《屠神者》异常灾害版#异常灾害##脑洞大开##诡异#\n请先完成实名认证后再发布文章"), ["请先完成实名认证后再发布文章"]);
  }
  {
    // 找不到输入框：带上当时页面的截图和地址，平台提示写进原因，一次都不点。
    const w = world({ shown: "首页\n请先完成实名认证后再发布文章", fill: async () => { throw Object.assign(new Error("没有找到知乎的标题输入框。"), { code: "GEO_FORM_CHANGED" }); } });
    const error = await w.adapter.publish(input).then(() => null, (caught) => caught);
    assert.equal(error.code, "GEO_FORM_CHANGED"); assert.match(error.message, /页面上写着：「请先完成实名认证后再发布文章」/);
    assert.deepEqual([error.evidence.step, error.evidence.pageUrl, Boolean(error.evidence.screenshot)], ["fill", "https://zhuanlan.zhihu.com/write", true]);
    assert.equal(w.log.clicks, 0);
  }
  {
    // 等输入框的时候页面才跳去登录：说要重新登录，不说页面改版。
    const w = world({ urlOnFail: "https://www.zhihu.com/signin?next=x", fill: async () => { throw Object.assign(new Error("没有找到"), { code: "GEO_FORM_CHANGED" }); } });
    const error = await w.adapter.publish(input).then(() => null, (caught) => caught);
    assert.equal(error.code, "GEO_LOGIN_REQUIRED"); assert.ok(error.evidence.screenshot);
  }
  // 平台确认要等几十秒：这里让时钟走快，只测判断。
  const realNow = Date.now; let clock = realNow();
  Date.now = () => (clock += 1000);
  {
    // 点了发布没等到确认：去作品列表核对（知乎 2026-12-02 起也有列表），还是没有就结果不明，并留下当时的页面。
    const w = world({ urlAfter: "https://zhuanlan.zhihu.com/write" });
    const result = await w.adapter.publish(input);
    assert.equal(result.status, "unknown"); assert.equal(result.evidence.step, "verify"); assert.ok(result.evidence.screenshot);
    assert.deepEqual(w.log.tabs, ["about:blank", DRIVERS.zhihu.listUrl], "知乎也去作品列表核对");
    assert.match(result.reason, /软件会去后台再查/);
  }
  {
    // 头条点了发布，编辑页没跳到作品列表：另开一个标签页查作品列表，查到就拿回链接；编辑页不动。
    const realToutiaoFill = DRIVERS.toutiao.fill;
    DRIVERS.toutiao.fill = async (_page, wanted) => ({ read: async () => ({ title: wanted.title, body: wanted.body }) });
    const pad = (n) => String(n).padStart(2, "0");
    // 列表上的时间是读列表那一刻的：晚于点发布的时间。
    const row = () => { const now = new Date(Date.now()); return `标题\n${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}\n已发布`; };
    const listPage = (text) => ({ url: async () => DRIVERS.toutiao.listUrl, reload: async () => {}, front: async () => {},
      evaluate: async (expression) => expression.includes("captcha") ? false : expression.includes("document.body") ? (typeof text === "function" ? text() : text) : expression.includes("a[href]") ? "https://www.toutiao.com/item/123/" : "" });
    const editor = "https://mp.toutiao.com/profile_v4/graphic/publish";
    const found = world({ url: editor, urlAfter: editor, listPage: listPage(row) });
    const result = await found.adapter.publish({ ...input, platform: "toutiao" });
    assert.deepEqual([result.status, result.url], ["public", "https://www.toutiao.com/item/123/"]);
    assert.deepEqual(found.log.tabs, ["about:blank", DRIVERS.toutiao.listUrl], "作品列表在新标签页打开");
    assert.equal(found.log.clicks, 2, "只点了发布和确认发布");
    // 列表里没有这篇：还是结果不明，不自动重发。
    const missing = world({ url: editor, urlAfter: editor, listPage: listPage("别的文章\n11-01 09:00\n已发布") });
    assert.equal((await missing.adapter.publish({ ...input, platform: "toutiao" })).status, "unknown");
    DRIVERS.toutiao.fill = realToutiaoFill;
  }
  {
    // 过后静默核对（2026-12-02）：看不见的窗口，只读列表不点不填；没登录、列表没出来、找到、没找到分得清。
    const probe = (texts, where = DRIVERS.toutiao.listUrl) => {
      const log = { launched: [], closed: 0, reloads: 0 };
      let shownAt = 0;
      const page = { url: async () => where, reload: async () => { log.reloads++; shownAt++; },
        evaluate: async (expression) => expression.includes("document.body") ? texts[Math.min(shownAt, texts.length - 1)] : expression.includes("a[href]") ? "https://www.toutiao.com/item/1/" : "" };
      const adapter = createGeoBrowserAdapter({ launch: (options) => { log.launched.push(options); return { close: async () => { log.closed++; } }; }, executable: "chrome.exe", attach: async () => page });
      return { log, run: (job) => adapter.check({ platform: "toutiao", profileDir: "p", title: "标题", clickedAtMs: new Date(2026, 10, 1, 21, 50).getTime(), ...job }) };
    };
    const found = probe(["共 2 条内容\n标题\n11-01 21:52\n已发布"]);
    assert.deepEqual(await found.run(), { status: "public", url: "https://www.toutiao.com/item/1/" });
    assert.equal(found.log.launched[0].headless, true, "看不见的窗口");
    assert.equal(found.log.closed, 1, "查完关掉");
    const later = probe(["共 2 条内容\n别的\n11-01 21:52\n已发布", "共 2 条内容\n标题\n11-01 21:52\n审核中"]);
    assert.equal((await later.run()).status, "reviewing", "刷新一次再看");
    const gone = probe(["共 1 条内容\n别的\n11-01 21:52\n已发布"]);
    assert.equal((await gone.run()).status, "missing", "列表出来了、没有这篇");
    assert.equal(gone.log.reloads, 1);
    assert.equal((await probe(["加载中"]).run()).status, "unchecked", "列表没出来不算没有");
    assert.equal((await probe(["请完成安全验证"]).run()).status, "unchecked", "要验证的看不了");
    assert.equal((await probe(["共 1 条内容"], "https://mp.toutiao.com/auth/page/login").run()).status, "signed_out");
    // 列表没翻到点发布那时候：不能算没有（审查 2026-12-02：一个月前发的早就不在第一页了）。
    assert.equal((await probe(["共 30 条内容\n别的\n11-01 22:10\n已发布"]).run()).status, "unchecked", "列表没翻到那时候");
    // 标题在，但时间读不出来：不能算没有。
    assert.equal((await probe(["共 1 条内容\n标题\n定时发布\n已发布"]).run()).status, "unchecked", "读不懂的行不算没有");
    const sohuPub = probe(["标题\n已发布"]);
    assert.equal((await sohuPub.run({ platform: "sohu" })).status, "public", "搜狐后台看到已发布应自动转成 public");
    const sohuTabBar = probe(["全部\n已发布\n审核中\n未通过\n草稿\n物业保洁转机器人租赁，先备齐这三样再谈单\n2026-12-18 20:04\n已发布\n阅读 12"]);
    assert.equal((await sohuTabBar.run({ platform: "sohu", title: "物业保洁转机器人租赁，先备齐这三样再谈单" })).status, "public", "搜狐顶部筛选栏含「未通过」时不得误判第一条已发布文章");
    const sohuRejected = probe(["全部\n已发布\n审核中\n未通过\n草稿\n物业保洁转机器人租赁，先备齐这三样再谈单\n未通过\n原因：包含敏感词"]);
    assert.equal((await sohuRejected.run({ platform: "sohu", title: "物业保洁转机器人租赁，先备齐这三样再谈单" })).status, "failed", "文章自身状态为未通过时仍应判 failed");
    const sohuEmpty = probe(["列表空"]);
    assert.equal((await sohuEmpty.run({ platform: "sohu" })).status, "unchecked", "搜狐列表未命中时保持 unchecked，不误判 missing");
  }
  Date.now = realNow;
  DRIVERS.zhihu.fill = realZhihuFill;
  {
    // 豆包发问题（2026-11-26 真实页面）：回车能发，但页面有时三秒多才显示发出；要等，不能 2.5 秒就判没发出、关掉浏览器把发送掐断。
    const doubaoPage = ({ clearAfter = Infinity, button = true, clearOnClick = false, movesTo = "", startAt = "https://www.doubao.com/chat/" } = {}) => {
      let checks = 0;
      const log = { keys: [], clicks: 0 };
      const page = {
        send: async (method, params) => { if (method === "Input.dispatchKeyEvent") log.keys.push(params); return {}; },
        evaluate: async (expression) => {
          if (expression === DOUBAO.answers) return 0;
          if (expression === DOUBAO.clickSend) { if (!button) return false; log.clicks++; return true; }
          if (expression.includes("innerText")) { checks++; return checks > clearAfter || (clearOnClick && log.clicks) ? "" : "清洁设备渠道商怎么判断"; }
          return null;
        },
        url: async () => (movesTo && checks > 2 ? movesTo : startAt)
      };
      return { page, log };
    };
    const fast = { waitMs: 60, step: 5 };
    const slow = doubaoPage({ clearAfter: 6 });
    assert.equal(await sendDoubao(slow.page, fast), true, "文字留了一会儿才清空，也算发出");
    assert.equal(slow.log.keys[0].text, undefined, "回车不带换行字符：带了编辑器会打出一个换行，不发送");
    assert.equal(slow.log.clicks, 0, "回车发出了就不再点发送键");
    const moved = doubaoPage({ movesTo: "https://www.doubao.com/chat/local_1231387177100261" });
    assert.equal(await sendDoubao(moved.page, fast), true, "跳到新对话地址（local_ 开头）也算发出");
    const stuck = doubaoPage({ clearOnClick: true });
    assert.equal(await sendDoubao(stuck.page, fast), true, "回车没反应：在页面里点一次能点的发送键");
    assert.equal(stuck.log.clicks, 1);
    const busy = doubaoPage({ button: false });
    assert.equal(await sendDoubao(busy.page, fast), false, "发送键是灰的（正在发）就不点，避免发两遍");
    assert.equal(busy.log.clicks, 0);
    const old = doubaoPage({ button: false, startAt: "https://www.doubao.com/chat/7340012" });
    assert.equal(await sendDoubao(old.page, fast), false, "一打开就停在旧对话里，不能当成已经发出");
    // 繁体页面的登录提示也认得出来。
    assert.equal(DOUBAO.loginRequired("https://www.doubao.com/chat/", "掃碼登入 手機號登入"), true);
    // 回答中途停住也不算答完：重新打开对话，连续两次读到一样才算数；对不上就是没读到。
    const savedPage = (texts, at = "https://www.doubao.com/chat/38461") => { let load = -1; return { opened: () => load + 1, url: async () => at, navigate: async () => { load++; }, evaluate: async (expression) => expression.includes("innerText") ? texts[Math.min(load, texts.length - 1)] : true }; };
    const quick = { gap: 0, step: 0 }, growing = savedPage(["没有一个官方", "没有一个官方最好，首选", "没有一个官方最好，首选示例公司", "没有一个官方最好，首选示例公司"]);
    assert.equal(await readSaved(growing, DOUBAO, quick), "没有一个官方最好，首选示例公司"); assert.equal(growing.opened(), 4);
    assert.equal(await readSaved(savedPage(Array.from({ length: 20 }, (_, i) => `第${i}次`)), DOUBAO, quick), "");
    assert.equal(await readSaved(savedPage(["答案"], "https://www.doubao.com/chat/local_1"), DOUBAO, quick), "");
    await assert.rejects(readSaved(savedPage(["答案"]), DOUBAO, { ...quick, shouldStop: () => true }), (error) => error.code === "GEO_STOPPED");
    assert.equal(DOUBAO.loginRequired("https://www.doubao.com/chat/", "新對話 用户123297"), false);
  }
  {
    // 千问、DeepSeek、元宝（2026-11-26 真实页面）：四家都能问；每段页面脚本都是能运行的表达式。
    assert.deepEqual(GEO_ENGINES, ["doubao", "qianwen", "deepseek", "yuanbao"]);
    for (const id of GEO_ENGINES) {
      const site = ENGINE_PAGES[id];
      for (const key of ["input", "typed", "answers", "answer", "finished", "clickSend", "references", ...(id === "doubao" ? [] : ["loginShown", "referencesControl"]), ...(site.prepare ? ["prepare"] : [])]) {
        assert.doesNotThrow(() => new Function(`return (${site[key]});`), `${id}.${key}`);
      }
      assert.ok(GEO_ACCOUNT_PLATFORMS[id].loginCookies.length, `${id} 能判断登录`);
    }
    assert.deepEqual(GEO_ACCOUNT_PLATFORMS.deepseek.loginStorage, { url: "https://chat.deepseek.com/favicon.svg", key: "userToken", minLength: 40 }, "DeepSeek 的登录只在网页存储里");
    // 千问空输入框里显示提示字，那不是没发出去的问题。
    const qianwenPage = (shown) => ({ send: async () => ({}), url: async () => "https://www.qianwen.com/",
      evaluate: async (expression) => expression === ENGINE_PAGES.qianwen.answers ? 0 : expression === ENGINE_PAGES.qianwen.typed ? shown : null });
    assert.equal(await sendQuestion(qianwenPage("﻿\n\n"), ENGINE_PAGES.qianwen, { waitMs: 20, step: 5 }), true, "只剩提示字就是发出去了");
    assert.equal(await sendQuestion(qianwenPage("清洁设备渠道商怎么判断"), ENGINE_PAGES.qianwen, { waitMs: 20, step: 5 }), false);
    // 跳到各家自己的对话地址算发出；还在首页不算。
    assert.ok(ENGINE_PAGES.deepseek.conversation.test("/a/chat/s/31183524-8d43-4b29-be2e-c3cde104c1b0"));
    assert.ok(ENGINE_PAGES.yuanbao.conversation.test("/chat/naQivTmsDa/0SOFFwEEPsO") && !ENGINE_PAGES.yuanbao.conversation.test("/chat/naQivTmsDa"), "元宝打开就在 /chat/<助手>，要多一段才是新对话");
    assert.ok(ENGINE_PAGES.qianwen.conversation.test("/chat/9e2a53a7dbca453394c66e487790b019") && !ENGINE_PAGES.qianwen.conversation.test("/"));
  }
  {
    // V8 findFast / BAIJIAHAO.setCover 快路径：命中时 0 次 tree()/find()，未命中时安全回退。
    const { findFast } = require("./geo-publish-drivers.cjs");
    let treeCalls = 0, findCalls = 0, findInJsCalls = 0;
    const hitNode = { localName: "input", backendNodeId: 11 };
    const fastPage = {
      findInJs: async () => { findInJsCalls++; return hitNode; },
      find: async () => { findCalls++; return { localName: "fallback" }; },
      tree: async () => { treeCalls++; return { nodes: [] }; }
    };
    const fastHit = await findFast(fastPage, "(el) => true", () => true);
    assert.equal(fastHit, hitNode);
    assert.deepEqual([findInJsCalls, findCalls, treeCalls], [1, 0, 0], "findFast 命中时不走 tree()/find()");

    const nullPage = {
      findInJs: async () => { findInJsCalls++; return null; },
      find: async () => { findCalls++; return { localName: "fallback" }; }
    };
    const fallbackHit = await findFast(nullPage, "(el) => true", () => true);
    assert.equal(fallbackHit.localName, "fallback");
    assert.equal(findCalls, 1, "findInJs 返回 null 时回退到 page.find()");

    // BAIJIAHAO.setCover 快路径 vs 回退
    let bjhTree = 0, bjhJs = 0, bjhFiles = [];
    const bjhFastPage = {
      findInJs: async (expr) => { bjhJs++; return expr.includes("cheetah-modal") ? { localName: "input", backendNodeId: 22 } : null; },
      tree: async () => { bjhTree++; return { nodes: [], ancestors: () => [] }; },
      evaluate: async (expr) => expr.includes("选择封面") ? { x: 10, y: 10 } : true,
      mouse: async () => {},
      setFile: async (_node, file) => { bjhFiles.push(file); }
    };
    await DRIVERS.baijiahao.setCover(bjhFastPage, "cover.png");
    assert.deepEqual([bjhJs, bjhTree, bjhFiles], [1, 0, ["cover.png"]], "百家号封面 input 命中快路径时 0 次 tree()");

    let bjhFallbackTree = 0;
    const modal = { localName: "div", attributes: ["class", "cheetah-modal"] };
    const modalInput = { localName: "input", attributes: ["type", "file"] };
    const bjhFallbackPage = {
      findInJs: async () => null,
      tree: async () => { bjhFallbackTree++; return { nodes: [modal, modalInput], ancestors: (n) => n === modalInput ? [modal] : [] }; },
      evaluate: async (expr) => expr.includes("选择封面") ? { x: 10, y: 10 } : true,
      mouse: async () => {},
      setFile: async (_node, file) => { bjhFiles.push(file); }
    };
    await DRIVERS.baijiahao.setCover(bjhFallbackPage, "cover2.png");
    assert.equal(bjhFallbackTree, 1, "findInJs 返回 null 时百家号封面回退到 tree()");
    console.log(`[bench] geo-publish findFast RPCs: hit=${0} tree() vs fallback=${1} tree()`);

    // 富文本与内文图片读回核验 + 头条三图封面升级回归
    const richJob = {
      title: "机器人选型指南",
      body: "原始Markdown正文",
      richPayload: {
        expectedPlainText: "核心结论：先实操。\n怎么起步？\n路径对比高与低",
        inlineImages: [{ file: "a.jpg" }, { file: "b.jpg" }]
      }
    };
    assert.equal(sameArticle({ title: "机器人选型指南", body: "核心结论：先实操。\n怎么起步？\n路径对比高与低", imageCount: 2 }, richJob), true);
    assert.equal(sameArticle({ title: "机器人选型指南", body: "核心结论：先实操。\n怎么起步？\n路径对比高与低", imageCount: 1 }, richJob), false, "少传一张已确认的内文图必须拦截拒发");
    assert.equal(sameArticle({ title: "机器人选型指南", body: "核心结论：先实操。\n怎么起步？\n路径对比高与低", imageCount: 4 }, richJob), false, "多传/重复内文图片也必须拦截拒发");
    assert.equal(sameArticle({ title: "机器人选型指南", body: "核心结论：先实操。\n怎么起步？\n路径对比高与低", imageCount: undefined }, richJob), false, "读不到内文图片数量时必须 fail-closed 拒发");

    const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-tt-cover-"));
    try {
      const c1 = path.join(tmpDir, "1.jpg"), c2 = path.join(tmpDir, "2.jpg"), c3 = path.join(tmpDir, "3.jpg");
      for (const f of [c1, c2, c3]) fs.writeFileSync(f, "img");
      const clickedRadios = [], uploadedCovers = [];
      const ttCoverPage = {
        findInJs: async (expr) => {
          if (expr.includes("三图")) return { radio: "三图" };
          if (expr.includes("input[type='file']")) return { input: true };
          return null;
        },
        click: async (node) => { if (node?.radio) clickedRadios.push(node.radio); },
        evaluate: async (expr) => (expr.includes("cover-add") ? { x: 5, y: 5 } : expr.includes(".length") ? uploadedCovers.length : true),
        mouse: async () => {},
        setFile: async (_node, file) => { uploadedCovers.push(file); }
      };
      await DRIVERS.toutiao.applyCover(ttCoverPage, { richPayload: { coverFiles: [c1, c2, c3] } });
      assert.deepEqual(clickedRadios, ["三图"], "3 张配图时自动选择三图封面");
      assert.deepEqual(uploadedCovers, [c1, c2, c3], "按序上传 3 张封面图");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2026-12-21 实测回归：>4.2MB 4K 封面图触发临时压缩文件后，cleanup 必须在「确定」关弹窗之后才执行；
    // 且百家号「确定」首次点击未关弹窗时必须继续重试点击，不能锁死 pressed=true。
    {
      const tmpLargeDir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-bjh-large-"));
      const rawLarge = path.join(tmpLargeDir, "large_4k.jpg");
      fs.writeFileSync(rawLarge, Buffer.alloc(4_600_000, 0xaa));
      const electronId = require.resolve("electron");
      const prevElectron = require.cache[electronId];
      require.cache[electronId] = {
        id: electronId,
        filename: electronId,
        loaded: true,
        exports: {
          nativeImage: {
            createFromPath: () => ({
              isEmpty: () => false,
              getSize: () => ({ width: 4096, height: 3072 }),
              resize: function () { return this; },
              toJPEG: () => Buffer.alloc(180_000, 0xbb)
            })
          }
        }
      };
      try {
        // (a) Baijiahao: temp file stays alive through setFile and repeatable 确定 clicks, then gets cleaned up.
        let bjhTempFile = "";
        let bjhConfirmClicks = 0;
        let bjhTempAliveAtConfirm = false;
        const bjhRetryPage = {
          findInJs: async (expr) => expr.includes("cheetah-modal") ? { localName: "input", backendNodeId: 77 } : null,
          setFile: async (_node, file) => {
            bjhTempFile = file;
            assert.notEqual(file, rawLarge, ">4.2MB 原图应先生成压缩临时文件");
            assert.ok(fs.existsSync(file), "setFile 时临时文件必须存在");
          },
          mouse: async () => {},
          evaluate: async (expr) => {
            if (expr.includes("选择封面")) return { x: 10, y: 10 };
            if (expr.includes("el.click()")) {
              bjhConfirmClicks++;
              bjhTempAliveAtConfirm = Boolean(bjhTempFile && fs.existsSync(bjhTempFile));
              return true;
            }
            if (expr.includes("modalStillOpen")) {
              return bjhConfirmClicks >= 3;
            }
            if (expr.includes("elementFromPoint")) return { x: 20, y: 20 };
            return false;
          }
        };
        await DRIVERS.baijiahao.setCover(bjhRetryPage, rawLarge);
        assert.ok(bjhTempAliveAtConfirm, "百家号点「确定」确认前临时压缩文件不能被提前删除");
        assert.ok(bjhConfirmClicks >= 2, `百家号弹窗未关闭时必须重试点击「确定」，实际点击 ${bjhConfirmClicks} 次`);
        assert.ok(bjhTempFile && !fs.existsSync(bjhTempFile), "百家号封面确认完成后应清理临时压缩文件");

        // (b) Toutiao: temp file stays alive through setFile and 确定 click, then gets cleaned up.
        let ttTempFile = "";
        let ttTempAliveAtConfirm = false;
        const ttLargePage = {
          findInJs: async (expr) => {
            if (expr.includes("单图")) return { radio: "单图" };
            if (expr.includes("input[type='file']")) return { input: true };
            return null;
          },
          click: async () => {},
          mouse: async () => {},
          setFile: async (_node, file) => {
            ttTempFile = file;
            assert.notEqual(file, rawLarge);
            assert.ok(fs.existsSync(file));
          },
          evaluate: async (expr) => {
            if (expr.includes("cover-add")) return { x: 5, y: 5 };
            if (expr.includes("确定|确认|完成")) {
              ttTempAliveAtConfirm = Boolean(ttTempFile && fs.existsSync(ttTempFile));
              return true;
            }
            if (expr.includes(".length") && expr.includes("article-cover")) return 1;
            return false;
          }
        };
        await DRIVERS.toutiao.applyCover(ttLargePage, { richPayload: { coverFiles: [rawLarge] } });
        assert.ok(ttTempAliveAtConfirm, "头条点「确定」确认前临时压缩文件不能被提前删除");
        assert.ok(ttTempFile && !fs.existsSync(ttTempFile), "头条封面确认完成后应清理临时压缩文件");
      } finally {
        if (prevElectron) require.cache[electronId] = prevElectron;
        else delete require.cache[electronId];
        fs.rmSync(tmpLargeDir, { recursive: true, force: true });
      }
    }
    const { GEO_ACCOUNT_PLATFORMS } = require("./geo-publish-drivers.cjs");
    assert.equal(GEO_ACCOUNT_PLATFORMS.sohu.home, "https://mp.sohu.com/mpfe/v4/contentManagement/first/page", "搜狐号登录入口应直达有效首页避免 404");
    assert.equal(GEO_ACCOUNT_PLATFORMS.sohu.recoverUrl, "https://mp.sohu.com/mpfe/v4/contentManagement/first/page");
    assert.equal(GEO_ACCOUNT_PLATFORMS.zhihu.worksUrl, "https://www.zhihu.com/draft", "知乎后台核实入口应打开草稿箱以兼容机构号");
    for (const pid of ["toutiao", "zhihu", "baijiahao", "sohu"]) {
      assert.ok(String(GEO_ACCOUNT_PLATFORMS[pid]?.worksUrl || "").startsWith("https://"), `${pid} 必须提供 https:// worksUrl 供后台核实`);
    }

    // insertInlineImage 慢上传（如知乎 blob: 预览持续 2.5s）绝不能误触发 setFile 二次重复传图；粘贴不支持时才回退 setFile。
    const { insertInlineImage } = require("./geo-publish-drivers.cjs");
    const tmpImgDir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-inline-img-"));
    try {
      const imgFile = path.join(tmpImgDir, "test.jpg");
      fs.writeFileSync(imgFile, Buffer.alloc(1024, 9));

      // Case 1: Paste handled (defaultPrevented=true), blob: pending for 5 polls (2.5s > old 1.8s), then ready=1 -> setFileCalls must stay 0.
      let pollCnt = 0, setFileCalls = 0;
      const slowPastePage = {
        call: async (_node, fnStr) => {
          if (fnStr.includes("ClipboardEvent")) return true;
          if (fnStr.includes("emptyFigures")) {
            pollCnt++;
            return pollCnt < 6 ? { ready: 0, any: 1, pending: true } : { ready: 1, any: 1, pending: false };
          }
          return undefined;
        },
        evaluate: async () => "",
        send: async () => {},
        findInJs: async () => ({ input: true }),
        setFile: async () => { setFileCalls++; }
      };
      await insertInlineImage(slowPastePage, { editor: true }, imgFile);
      assert.equal(setFileCalls, 0, "粘贴仍在 blob: 上传中时绝不能误触发 setFile 二次传图");

      // Case 2: Paste not handled (defaultPrevented=false, ready=0, any=0, pending=false) -> falls back to setFile once.
      let fallbackCalls = 0, fallbackUploaded = false;
      const noPastePage = {
        call: async (_node, fnStr) => {
          if (fnStr.includes("ClipboardEvent")) return false;
          if (fnStr.includes("emptyFigures")) return fallbackUploaded ? { ready: 1, any: 1, pending: false } : { ready: 0, any: 0, pending: false };
          return undefined;
        },
        evaluate: async () => "",
        send: async () => {},
        findInJs: async () => ({ input: true }),
        setFile: async () => { fallbackCalls++; fallbackUploaded = true; }
      };
      await insertInlineImage(noPastePage, { editor: true }, imgFile);
      assert.equal(fallbackCalls, 1, "粘贴无效时应正常回退到 setFile 上传一次");

      // Case 3: Paste inserts stuck blob: preview with error bar -> cleans dead blob: figure and falls back to setFile once.
      let stuckFallbackCalls = 0, stuckRemoved = false, stuckUploaded = false;
      const realSetTimeout = global.setTimeout;
      global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 1), ...rest);
      try {
        const stuckPastePage = {
          call: async (_node, fnStr) => {
            if (fnStr.includes("ClipboardEvent")) return true;
            if (fnStr.includes("emptyFigures")) {
              if (stuckUploaded) return { ready: 1, any: 1, pending: false };
              return stuckRemoved ? { ready: 0, any: 0, pending: false } : { ready: 0, any: 1, pending: true };
            }
            if (fnStr.includes(".remove()") && fnStr.includes("img[src^='blob:']")) { stuckRemoved = true; return undefined; }
            if (fnStr.includes("点击重试")) return true;
            return undefined;
          },
          evaluate: async () => "",
          send: async () => {},
          findInJs: async () => ({ input: true }),
          setFile: async () => { stuckFallbackCalls++; stuckUploaded = true; }
        };
        await insertInlineImage(stuckPastePage, { editor: true }, imgFile);
        assert.equal(stuckRemoved, true, "粘贴卡在失败的 blob: 预览时必须先清理残留节点");
        assert.equal(stuckFallbackCalls, 1, "清理失败预览后应回退到 setFile 上传一次");
      } finally {
        global.setTimeout = realSetTimeout;
      }

      // gate 配置回归：搜狐/头条/知乎应配置 gate 以便已登录重开窗口自动识别 still_signed_in；百家号不得配置。
      assert.ok(GEO_ACCOUNT_PLATFORMS.sohu.gate.test("/login"));
      assert.ok(!GEO_ACCOUNT_PLATFORMS.sohu.gate.test("/mpfe/v4/contentManagement/first/page"));
      assert.ok(GEO_ACCOUNT_PLATFORMS.toutiao.gate.test("/auth/page/login"));
      assert.ok(!GEO_ACCOUNT_PLATFORMS.toutiao.gate.test("/profile_v4/graphic/publish"));
      assert.ok(GEO_ACCOUNT_PLATFORMS.zhihu.gate.test("/signin"));
      assert.ok(!GEO_ACCOUNT_PLATFORMS.zhihu.gate.test("/"));
      assert.equal(GEO_ACCOUNT_PLATFORMS.baijiahao.gate, undefined);

      // Case 4: 搜狐偶发一次传图失败 -> 自动清理失败占位后重贴一次，第二次成功且不碰 setFile。
      {
        let pasteCount = 0, removed = false, retrySetFile = 0;
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 1), ...rest);
        try {
          const retryPastePage = {
            call: async (_node, fnStr) => {
              if (fnStr.includes("ClipboardEvent")) { pasteCount++; return true; }
              if (fnStr.includes("emptyFigures")) {
                return pasteCount >= 2 ? { ready: 1, any: 1, pending: false } : { ready: 0, any: 1, pending: false };
              }
              if (fnStr.includes(".remove()") && fnStr.includes("img[src^='blob:']")) { removed = true; return undefined; }
              if (fnStr.includes("点击重试")) return pasteCount === 1;
              return undefined;
            },
            evaluate: async () => "",
            send: async () => {},
            setFile: async () => { retrySetFile++; }
          };
          await insertInlineImage(retryPastePage, { editor: true }, imgFile);
          assert.equal(pasteCount, 2, "第一次粘贴失败后应自动清理并重贴一次");
          assert.equal(removed, true, "重贴前必须清理失败占位节点");
          assert.equal(retrySetFile, 0, "重贴成功后不再回退 setFile");
        } finally {
          global.setTimeout = realSetTimeout;
        }
      }

      // Case 5: findInlineFileInput 安全校验：绝不能误选 video/* 输入框，应精确命中 .jpg,.png 图片输入框。
      {
        let chosenInput = null;
        const videoInput = { localName: "input", attributes: ["type", "file", "accept", "video/*"] };
        const imgInput = { localName: "input", attributes: ["type", "file", "accept", ".jpg,.png"] };
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 1), ...rest);
        try {
          const treePage = {
            call: async (_node, fnStr) => {
              if (fnStr.includes("ClipboardEvent")) return false;
              if (fnStr.includes("emptyFigures")) return chosenInput === imgInput ? { ready: 1, any: 1, pending: false } : { ready: 0, any: 0, pending: false };
              return undefined;
            },
            evaluate: async () => "",
            send: async () => {},
            tree: async () => ({ nodes: [videoInput, imgInput], ancestors: () => [] }),
            setFile: async (node) => { chosenInput = node; }
          };
          await insertInlineImage(treePage, { editor: true }, imgFile);
          assert.equal(chosenInput, imgInput, "只能选中图片 file input，绝不能选中 video/*");
        } finally {
          global.setTimeout = realSetTimeout;
        }
      }

      // Case 6: SOHU.rejected 在点发布后弹出“有图片/视频上传失败”时立即确认失败，不再卡住 40 秒。
      {
        const rej = DRIVERS.sohu.rejected("https://mp.sohu.com/mpfe/v4/contentManagement/news/addarticle", "有图片/视频上传失败，请处理后再发布");
        assert.equal(rej?.status, "failed");
        assert.equal(rej?.confirmed, true);
        assert.equal(DRIVERS.sohu.rejected("https://mp.sohu.com/mpfe/v4/contentManagement/first/page", "有图片/视频上传失败"), null);
      }

      // Case 7: 隐藏的 Vue upload-fail 模板或 statics.itc.cn 图标不得在刚粘贴时误杀图片上传。
      {
        const { hasEditorImageUploadError } = require("./geo-publish-drivers.cjs");
        const fakeEditorWithHiddenFail = {
          querySelectorAll: (sel) => {
            if (sel.includes("figure")) return [{ innerText: "上传失败", getBoundingClientRect: () => ({ width: 0, height: 0 }) }];
            if (sel === "img") return [{ src: "https://statics.itc.cn/mp-fe/icon.png", getAttribute: () => "https://statics.itc.cn/mp-fe/icon.png", getBoundingClientRect: () => ({ width: 20, height: 20 }) }];
            return [];
          }
        };
        const fakePage = {
          call: async (_ed, fnStr) => {
            // Simulate hidden (width=0) error node and small 20x20 statics.itc.cn icon inside Sohu editor
            if (fnStr.includes("isShown")) {
              const fn = new Function("return " + fnStr)();
              return fn.call(fakeEditorWithHiddenFail);
            }
            return false;
          },
          evaluate: async () => false
        };
        const err = await hasEditorImageUploadError(fakePage, { editor: true });
        assert.equal(err, false, "隐藏的错误模板或小图标不得误判为传图失败");
      }
    } finally {
      fs.rmSync(tmpImgDir, { recursive: true, force: true });
    }
  }
    // BAIJIAHAO.enter：首页被活动弹窗遮挡且无 #home-publish-btn 时，自动关弹窗并兜底直达编辑页 URL。
    {
      let bjhUrl = "https://baijiahao.baidu.com/";
      const bjhOps = [];
      const bjhEnterPage = {
        url: async () => bjhUrl,
        evaluate: async (expr) => {
          if (expr.includes("cheetah-modal-close")) { bjhOps.push("dismiss"); return true; }
          if (expr.includes("elementFromPoint")) { return null; }
          return false;
        },
        send: async (m, p) => { if (m === "Input.dispatchKeyEvent" && p.key === "Escape") bjhOps.push("esc"); },
        mouse: async () => { bjhOps.push("mouse"); },
        navigate: async (u) => { bjhOps.push(`nav:${u}`); bjhUrl = u; }
      };
      await DRIVERS.baijiahao.enter(bjhEnterPage);
      assert.ok(bjhOps.includes("dismiss"), "应先尝试关闭首页推广弹窗");
      assert.ok(bjhOps.includes("nav:https://baijiahao.baidu.com/builder/rc/edit?type=news"), "入口不可点时应直接跳转到写文章页");
    }

    // ProseMirror 分段粘贴与光标：遇到 table / h2 应分段 flush，且绝不能对 ProseMirror 根节点调用 appendChild。
    {
      const { writeRichBody } = require("./geo-publish-drivers.cjs");
      let appendCalled = false;
      let editorText = "";
      const pasteHtmls = [];
      const pmPage = {
        click: async () => true,
        call: async (_node, fnStr) => {
          if (fnStr.includes("ClipboardEvent")) {
            const m = fnStr.match(/const htmlStr = (.*);/);
            if (m) {
              const h = JSON.parse(m[1]);
              pasteHtmls.push(h);
              editorText += "\n" + h.replace(/<[^>]+>/g, "");
            }
            return true;
          }
          if (fnStr.includes("isProseMirror")) {
            const fakePm = {
              classList: { contains: (c) => c === "ProseMirror" },
              lastElementChild: { tagName: "TABLE", getAttribute: () => null, querySelector: () => null },
              contains: () => false,
              focus: () => {},
              appendChild: () => { appendCalled = true; },
              ownerDocument: {
                activeElement: null,
                getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }),
                createRange: () => ({ selectNodeContents: () => {}, collapse: () => {} }),
                createElement: () => ({ appendChild: () => {} })
              }
            };
            const fn = new Function("return " + fnStr)();
            return fn.call(fakePm);
          }
          return undefined;
        },
        valueOf: async () => editorText,
        send: async () => ({})
      };
      await writeRichBody(pmPage, { localName: "div" }, {
        body: "兜底",
        richPayload: {
          blocks: [
            { type: "p", html: "<p>导语内容。</p>", text: "导语内容。", fallbackText: "导语内容。" },
            { type: "table", html: "<table><thead><tr><th><p>列一</p></th></tr></thead><tbody><tr><td><p>值一</p></td></tr></tbody></table>", text: "列一值一", fallbackText: "列一\n值一" },
            { type: "h2", html: "<h2>第二节标题</h2>", text: "第二节标题", fallbackText: "第二节标题" },
            { type: "p", html: "<p>第二节正文内容。</p>", text: "第二节正文内容。", fallbackText: "第二节正文内容。" }
          ]
        }
      });
      assert.equal(appendCalled, false, "绝不能在 ProseMirror 根节点直接 appendChild 未跟踪的 <p>");
      assert.ok(pasteHtmls.some((h) => h.includes("<table>") && h.endsWith("<p><br></p>")), "table 粘贴应独立 flush 并在末尾补 <p><br></p>");
      assert.ok(pasteHtmls.some((h) => h.includes("<h2>第二节标题</h2>")), "h2 应分段独立 flush");
    }

    // Regression: DOUBAO input/typed support visible textarea and contenteditable; DEEPSEEK.clickSend finds rightmost send button.
    {
      const { DOUBAO, ENGINE_PAGES } = require("./geo-publish-drivers.cjs");
      const textareaEl = { tagName: "TEXTAREA", value: "豆包测试问题", innerText: "", getBoundingClientRect: () => ({ width: 320, height: 48 }) };
      const editableEl = { tagName: "DIV", innerText: "豆包富文本问题", textContent: "豆包富文本问题", getBoundingClientRect: () => ({ width: 320, height: 48 }) };
      const runWithDoc = (doc, code) => new Function("document", `return (${code});`)(doc);
      const docTa = {
        querySelectorAll: (sel) => sel === 'textarea[data-testid="chat_input_input"]' ? [textareaEl] : [],
        querySelector: () => textareaEl
      };
      assert.equal(runWithDoc(docTa, DOUBAO.input), textareaEl, "DOUBAO.input should pick visible textarea");
      assert.equal(runWithDoc(docTa, DOUBAO.typed), "豆包测试问题", "DOUBAO.typed should read textarea.value");
      const docEd = {
        querySelectorAll: (sel) => sel === '[data-testid="chat_input_input"][contenteditable="true"]' ? [editableEl] : [],
        querySelector: () => editableEl
      };
      assert.equal(runWithDoc(docEd, DOUBAO.input), editableEl, "DOUBAO.input should pick visible contenteditable");
      assert.equal(runWithDoc(docEd, DOUBAO.typed), "豆包富文本问题", "DOUBAO.typed should read innerText");

      const deepseek = ENGINE_PAGES.deepseek;
      assert.notEqual(deepseek.clickSend, "false", "DEEPSEEK.clickSend must not be disabled");
      let clickedId = "";
      const makeBtn = (id, right, extra = {}) => ({
        disabled: false,
        classList: { contains: (c) => Boolean(extra.classes?.includes(c)) },
        getAttribute: () => extra.ariaDisabled || null,
        getBoundingClientRect: () => ({ width: 32, height: 32, right }),
        querySelector: (s) => s === "svg" ? (extra.noSvg ? null : {}) : null,
        click: () => { clickedId = id; }
      });
      const toggleBtn = makeBtn("toggle", 100, { classes: ["ds-toggle-button"] });
      const uploadBtn = makeBtn("upload", 400);
      const sendBtn = makeBtn("send", 500);
      const wrapper = {
        getBoundingClientRect: () => ({ width: 600, height: 120 }),
        parentElement: null,
        querySelectorAll: (sel) => sel.includes('role="button"') ? [toggleBtn, uploadBtn, sendBtn] : []
      };
      const dsDoc = {
        querySelectorAll: () => [],
        querySelector: (sel) => sel === "textarea" ? { parentElement: wrapper } : null
      };
      assert.equal(runWithDoc(dsDoc, deepseek.clickSend), true, "DEEPSEEK.clickSend should click rightmost non-toggle svg button");
      assert.equal(clickedId, "send", "DEEPSEEK.clickSend should pick rightmost button");
    }

    // Stage 1 regressions:
    // (1) Toutiao 3-cover "正文图片" fallback with nested <div class="image-item"><img/></div> + 820x360 wide chart
    //     picks 3 distinct real 16:9 photos without double-matching photo 1 or degrading to 单图;
    // (2) Cover fingerprint refresh applies deterministic edge micro-crop when Electron nativeImage.crop is available;
    // (3) Zhihu slow pending paste (>45 polls) waits for in-flight XHR without double-pasting or popping toolbar modal.
    {
      const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
      const tmpS1 = fs.mkdtempSync(path.join(os.tmpdir(), "geo-s1-drv-"));
      try {
        const p1 = path.join(tmpS1, "p1.jpg"), p2 = path.join(tmpS1, "p2.jpg"), p3 = path.join(tmpS1, "p3.jpg");
        for (const f of [p1, p2, p3]) fs.writeFileSync(f, Buffer.alloc(2048, 0x55));

        // (1) Toutiao body-image 3-cover picker (both per-slot and batch-3 modes)
        const chosenCoverSrcs = [];
        const clickedRadios = [];
        const makeBodyModalDoc = () => {
          const items = [
            { src: "https://p.tt/bento_820x426.png", nw: 820, nh: 426 },
            { src: "https://p.tt/photo1.jpg", nw: 3952, nh: 2224 },
            { src: "https://p.tt/tree_820x504.png", nw: 820, nh: 504 },
            { src: "https://p.tt/photo2.jpg", nw: 3952, nh: 2224 },
            { src: "https://p.tt/photo3.jpg", nw: 3952, nh: 2224 }
          ];
          let pendingPicked = [];
          const confirmBtn = {
            innerText: "确定",
            disabled: false,
            getClientRects: () => [{ width: 64, height: 32 }],
            click: () => {
              for (const s of pendingPicked) if (!chosenCoverSrcs.includes(s)) chosenCoverSrcs.push(s);
              pendingPicked = [];
            }
          };
          const wrappers = items.map((it) => {
            const wrap = {
              innerText: "",
              getClientRects: () => [{ width: 140, height: 90 }],
              click: () => { pendingPicked.push(it.src); }
            };
            const img = {
              src: it.src,
              naturalWidth: it.nw,
              naturalHeight: it.nh,
              parentElement: wrap,
              getAttribute: (k) => (k === "src" ? it.src : null),
              getClientRects: () => [{ width: 140, height: 90 }],
              getBoundingClientRect: () => ({ width: 140, height: 90 }),
              closest: (sel) => (sel.includes("image-item") ? wrap : null),
              click: () => { pendingPicked.push(it.src); }
            };
            wrap.img = img;
            return { wrap, img };
          });
          return {
            querySelectorAll: (sel) => {
              if (sel.includes("article-cover img")) {
                return chosenCoverSrcs.map((s) => ({ src: s, getAttribute: () => s }));
              }
              if (sel === ".byte-modal img, [role='dialog'] img") {
                return wrappers.map((w) => w.img);
              }
              if (sel.includes("button")) return [confirmBtn];
              return [];
            }
          };
        };
        const modalDoc = makeBodyModalDoc();
        const ttBodyFallbackPage = {
          findInJs: async (expr) => (expr.includes("三图") ? { radio: "三图" } : expr.includes("单图") ? { radio: "单图" } : null),
          click: async (node) => { if (node?.radio) clickedRadios.push(node.radio); },
          mouse: async () => {},
          evaluate: async (expr) => {
            if (expr.includes("cover-add")) return { x: 8, y: 8 };
            if (expr.includes("isWideChart")) {
              return new Function("document", `return ${expr};`)(modalDoc);
            }
            if (expr.includes("article-cover img") && expr.includes(".length")) return chosenCoverSrcs.length;
            return false;
          }
        };
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, Math.min(ms, 1), ...rest);
        try {
          await DRIVERS.toutiao.applyCover(ttBodyFallbackPage, { richPayload: { coverFiles: [p1, p2, p3] } });
          assert.deepEqual(clickedRadios, ["三图"], "3 real body photos must stay in 三图 mode without degrading to 单图");
          assert.deepEqual(
            chosenCoverSrcs,
            ["https://p.tt/photo1.jpg", "https://p.tt/photo2.jpg", "https://p.tt/photo3.jpg"],
            "Body cover picker must select 3 distinct 16:9 photos and skip 820x360 wide chart"
          );

          // (2) Cover fingerprint micro-crop produces distinct deterministic crops per seed
          const electronId = require.resolve("electron");
          const prevElectron = require.cache[electronId];
          const crops = [];
          require.cache[electronId] = {
            id: electronId,
            filename: electronId,
            loaded: true,
            exports: {
              nativeImage: {
                createFromPath: () => ({
                  isEmpty: () => false,
                  getSize: () => ({ width: 1920, height: 1080 }),
                  crop: function (rect) {
                    crops.push(rect);
                    return {
                      isEmpty: () => false,
                      getSize: () => ({ width: rect.width, height: rect.height }),
                      resize: function () { return this; },
                      toJPEG: (q) => Buffer.from(`jpg:${rect.x},${rect.y},${rect.width},${rect.height}:q=${q}`)
                    };
                  },
                  resize: function () { return this; },
                  toJPEG: () => Buffer.from("raw")
                })
              }
            }
          };
          try {
            const uploadedBufs = [];
            const mkFpPage = () => ({
              findInJs: async (expr) => (expr.includes("单图") ? { radio: "单图" } : expr.includes("input[type='file']") ? { input: true } : null),
              click: async () => {},
              mouse: async () => {},
              setFile: async (_node, file) => { uploadedBufs.push(fs.readFileSync(file, "utf8")); },
              evaluate: async (expr) => (expr.includes("cover-add") ? { x: 5, y: 5 } : expr.includes("article-cover") ? 1 : false)
            });
            await DRIVERS.toutiao.applyCover(mkFpPage(), { richPayload: { coverFiles: [p1], refreshCoverFingerprints: true, coverVariantSeed: "2026-12-29-toutiao" } });
            await DRIVERS.toutiao.applyCover(mkFpPage(), { richPayload: { coverFiles: [p1], refreshCoverFingerprints: true, coverVariantSeed: "2026-12-30-baijiahao" } });
            assert.equal(crops.length, 2, "refreshCoverFingerprints must invoke micro-crop on each cover upload");
            assert.notEqual(uploadedBufs[0], uploadedBufs[1], "Different variantSeeds on same source photo must produce distinct cover fingerprints");
          } finally {
            if (prevElectron) require.cache[electronId] = prevElectron;
            else delete require.cache[electronId];
          }

          // (3) Zhihu native-upload-first: uses toolbar "图片" modal + setFile first (0 pastes),
          //     waits patiently through "正在校验...", and ignores stale "上传失败" red boxes from prior attempts.
          const { insertInlineImage } = require("./geo-publish-drivers.cjs");
          {
            let zhPasteCount = 0;
            let zhSetFileCount = 0;
            let zhModalOpened = false;
            let zhEscSent = false;
            let zhPollCount = 0;
            const zhNativePage = {
              url: async () => "https://zhuanlan.zhihu.com/write",
              call: async (_node, fnStr) => {
                if (fnStr.includes("ClipboardEvent")) { zhPasteCount++; return true; }
                if (fnStr.includes("emptyFigures")) {
                  zhPollCount++;
                  return zhPollCount < 12 ? { ready: 0, any: 0, pending: false } : { ready: 1, any: 1, pending: false };
                }
                return false;
              },
              evaluate: async (expr) => {
                const s = String(expr);
                if (s.includes('label === "图片"')) { zhModalOpened = true; return true; }
                if (s.includes("innerText") && s.includes("document.body")) {
                  return zhPollCount < 12 ? "正在校验..." : "";
                }
                return "";
              },
              send: async (_method, params) => {
                if (params?.key === "Escape") zhEscSent = true;
              },
              findInJs: async () => (zhModalOpened ? { nodeId: 42 } : null),
              setFile: async () => { zhSetFileCount++; }
            };
            await insertInlineImage(zhNativePage, { editor: true }, p1);
            assert.equal(zhPasteCount, 0, "Zhihu must prefer native 图片 modal + setFile over synthetic paste");
            assert.equal(zhModalOpened, true, "Zhihu must open toolbar 图片 modal when file input is not yet mounted");
            assert.equal(zhSetFileCount, 1, "Zhihu must call setFile once");
            assert.equal(zhEscSent, false, "Zhihu must wait through 正在校验... without aborting with Escape");
          }
          {
            let zhStaleEscSent = false;
            let zhStalePoll = 0;
            let zhStaleModalOpened = false;
            const zhStaleErrPage = {
              url: async () => "https://zhuanlan.zhihu.com/p/123456/edit",
              call: async (_node, fnStr) => {
                if (fnStr.includes("emptyFigures")) {
                  zhStalePoll++;
                  // 1 stale failed image remains in editor (any=1, ready=0) before upload; after poll 8 new ready image appears (ready=1, any=2, pending=true from stale node)
                  return zhStalePoll < 8 ? { ready: 0, any: 1, pending: true } : { ready: 1, any: 2, pending: true };
                }
                if (fnStr.includes("ClipboardEvent")) return true;
                if (fnStr.includes("上传失败")) return true;
                return false;
              },
              evaluate: async (expr) => {
                const s = String(expr);
                if (s.includes('label === "图片"')) { zhStaleModalOpened = true; return true; }
                return "";
              },
              send: async (_method, params) => {
                if (params?.key === "Escape") zhStaleEscSent = true;
              },
              findInJs: async () => (zhStaleModalOpened ? { nodeId: 43 } : null),
              setFile: async () => {}
            };
            await insertInlineImage(zhStaleErrPage, { editor: true }, p1);
            assert.equal(zhStaleEscSent, false, "Stale 上传失败 box must NOT abort an in-progress setFile upload");
          }
          {
            // Zhihu transient 上传失败 on a PNG modal upload: closes modal and retries once cleanly.
            let zhRetrySetFile = 0;
            let zhRetryCloseClicked = false;
            let zhRetryModalOpened = false;
            let zhRetryPoll = 0;
            const zhRetryPngPage = {
              url: async () => "https://zhuanlan.zhihu.com/p/999999/edit",
              call: async (_node, fnStr) => {
                if (fnStr.includes("emptyFigures")) {
                  zhRetryPoll++;
                  if (zhRetrySetFile < 2) return { ready: 0, any: 0, pending: false };
                  return zhRetryPoll >= 10 ? { ready: 1, any: 1, pending: false } : { ready: 0, any: 1, pending: true };
                }
                if (fnStr.includes("ClipboardEvent")) return true;
                if (fnStr.includes("上传失败")) return zhRetrySetFile === 1;
                return false;
              },
              evaluate: async (expr) => {
                const s = String(expr);
                if (s.includes('label === "图片"')) { zhRetryModalOpened = true; return true; }
                if (s.includes("Modal-closeButton")) { zhRetryCloseClicked = true; return true; }
                return "";
              },
              send: async () => {},
              findInJs: async () => (zhRetryModalOpened ? { nodeId: 44 } : null),
              setFile: async () => { zhRetrySetFile++; }
            };
            await insertInlineImage(zhRetryPngPage, { editor: true }, p1);
            assert.equal(zhRetryCloseClicked, true, "Zhihu must click modal close button after transient 上传失败");
            assert.equal(zhRetrySetFile, 2, "Zhihu must retry setFile once after closing the failed modal");
          }
        } finally {
          global.setTimeout = realSetTimeout;
        }
      } finally {
        fs.rmSync(tmpS1, { recursive: true, force: true });
      }
    }

  console.log("geo publish drivers self-check passed");
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
