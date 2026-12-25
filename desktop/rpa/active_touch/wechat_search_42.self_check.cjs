// WeChat 4.2 search popup (field 2026-11-03 on 4.2.0.8, reproduced on the
// development machine with 4.2.0.12). The popup no longer ends with a
// "搜索网络结果" row, so every contact was skipped as search-r008. Lines and
// positions below are the Windows OCR output of the real 4.2.0.12 capture.
const assert = require("node:assert/strict");
const { resolveWechatSearchResultObservation, isVerifiedWechatSearchResultMode } = require("./wechat_search_result_resolver.cjs");

const line = (text, left, top, right, bottom) => ({ text, left, top, right, bottom,
  x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) });
const popup = { left: 56, top: 63, right: 424, bottom: 287 };
const realLines = () => [
  line("常 便 用", 104, 83, 139, 95), // 最常使用, misread as OCR does
  line("微 信 ． 号 ： wakeup2829", 136, 142, 250, 155),
  line("G)", 369, 128, 383, 142), // the info icon on the contact row
  line("群 聊", 92, 179, 116, 191),
  line("鑫", 101, 214, 118, 230), // group avatar fragments
  line("0 到", 93, 231, 127, 248),
  line("玺 联 惠 客 户 经 理 蒜 多 尼 18017834287 、", 136, 213, 356, 227),
  line("包 含 ： 牲 （ 信 号 ： wakeup2829)", 136, 238, 309, 251)
];
const observe = (visualCandidates) => ({ uiaCandidates: [], ocrOk: true, captureSource: "popup",
  popupBounds: popup, popupDpi: 96, popupCandidateCount: 1, cropBounds: popup,
  visualCandidates, webSearchCandidates: [], webSearchTop: null });
const byId = (query) => ({ query, expectedName: "王成", queryType: "wechat_id" });
const byName = (query) => ({ query, expectedName: query, queryType: "name_fallback" });

// The exact WeChat ID under 最常使用 is clicked; the old code skipped it (r008).
const found = resolveWechatSearchResultObservation(observe(realLines()), byId("wakeup2829"));
assert.equal(found.status, "selected", JSON.stringify(found));
assert.equal(found.mode, "sectioned_wechat_id_visual");
assert.equal(isVerifiedWechatSearchResultMode(found.mode), true);
assert.ok(found.candidate.y > 128 && found.candidate.y < 179, "the click lands on the contact row, above 群聊");

// The ID appearing only inside a group row ("包含：...微信号...") is not a contact.
const groupOnly = realLines().filter((item) => !item.text.startsWith("微 信"));
groupOnly.push(line("包 含 ： 城 胜 （ 微 信 号 ： wakeup2829)", 136, 238, 309, 251));
const notContact = resolveWechatSearchResultObservation(observe(groupOnly.filter((item) => !item.text.startsWith("包 含 ： 牲"))), byId("wakeup2829"));
assert.notEqual(notContact.status, "selected", "a group member line must never be clicked");
assert.equal(notContact.reason, "exact_search_result_not_found", "so the name fallback search runs next");

// Two contacts with WeChat IDs in the section: never guess.
const two = [...realLines(), line("微 信 号 ： wakeup2829x", 136, 165, 252, 176)];
assert.equal(resolveWechatSearchResultObservation(observe(two), byId("wakeup2829")).rule_id, "search-r007");

// A longer ID that merely contains the query is vetoed.
const longer = realLines().map((item) => item.text.startsWith("微 信") ? line("微信号：wakeup28290", 136, 142, 252, 155) : item);
assert.notEqual(resolveWechatSearchResultObservation(observe(longer), byId("wakeup2829")).status, "selected");

// 13 customer PCs (1.3.13, 2026-11-15): the one listed contact's ID read a character off
// (S as 5, a dropped character) became search-r015 and a weaker name search. The single
// listed ID is now clicked as a name-verified result, never as an exact-ID one.
const misreadId = (text) => realLines().map((item) => item.text.startsWith("微 信") ? line(text, 136, 142, 250, 155) : item);
const near = resolveWechatSearchResultObservation(observe(misreadId("微信号：wakeup2B29")), byId("wakeup2829"));
assert.equal(near.mode, "sectioned_wechat_id_near", JSON.stringify(near));
assert.equal(isVerifiedWechatSearchResultMode(near.mode), false, "a near ID must still pass the chat-title check");
assert.equal(near.diagnostics.id_query_distance, 1);
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：wakeup282")), byId("wakeup2829")).rule_id, "search-r015",
  "a shorter reading may be a cut ID whose ellipsis OCR dropped");
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：wakeup282..")), byId("wakeup2829")).rule_id, "search-r015",
  "dots read for the ellipsis are a cut ID too");
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：wakeup28291")), byId("wakeup2829")).rule_id, "search-r015",
  "a longer ID containing the query is another account");
// Two edits are too many for a short ID, fine for a long one; a cut ID or two ID rows never match.
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：zhanq8Bx")), byId("zhang88x")).rule_id, "search-r015");
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：wakeuq2B2q")), byId("wakeup2829")).rule_id, "search-r015",
  "three edits are never the same ID");
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：wxzhang_5B8899")), byId("wxzhang_558890")).mode, "sectioned_wechat_id_near");
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：wakeup28…")), byId("wakeup2829")).rule_id, "search-r015");
assert.equal(resolveWechatSearchResultObservation(observe([...misreadId("微信号：wakeup2B29"), line("微 信 号 ： wakeup2830", 136, 165, 252, 176)]), byId("wakeup2829")).rule_id, "search-r007");
// An ID under 6 characters is never guessed.
assert.equal(resolveWechatSearchResultObservation(observe(misreadId("微信号：abc1e")), byId("abc1d")).rule_id, "search-r015");

// "网络查找微信号" or "查找" inside the contact section stops the click.
const lookup = [...realLines(), line("网 络 查 找 微 信 号", 136, 160, 260, 172)];
assert.notEqual(resolveWechatSearchResultObservation(observe(lookup), byId("wakeup2829")).status, "selected");

// Customer computer, WeChat 4.2.0.8 (2026-11-04, 1.2.49): OCR read no caption at
// all and every contact stopped as search-r022. Contacts come first in 4.2, so
// the exact, unique WeChat ID above the first other section is still clicked.
const noHeader = realLines().filter((item) => item.text !== "常 便 用");
const noHeaderFound = resolveWechatSearchResultObservation(observe(noHeader), byId("wakeup2829"));
assert.equal(noHeaderFound.mode, "sectioned_wechat_id_visual", JSON.stringify(noHeaderFound));
assert.ok(noHeaderFound.candidate.y < 179, "the click stays above 群聊");
// A logo avatar read as text ("玺联惠") sits beside the contact row; it is not a caption.
const logoAvatar = [...noHeader, line("玺 联 惠", 92, 140, 128, 156)];
assert.equal(resolveWechatSearchResultObservation(observe(logoAvatar), byId("wakeup2829")).mode, "sectioned_wechat_id_visual");
// Unrecognized text alone in the caption column could be another section: no click.
assert.notEqual(resolveWechatSearchResultObservation(observe([...noHeader, line("群 聊 龘", 92, 100, 128, 112)]), byId("wakeup2829")).status, "selected");
// Neither caption read: a group-member line ends the contact section, and the ID
// that appears only there is never a contact.
const captionless = noHeader.filter((item) => item.text !== "群 聊");
assert.equal(resolveWechatSearchResultObservation(observe(captionless), byId("wakeup2829")).mode, "sectioned_wechat_id_visual");
const memberOnly = captionless.filter((item) => !item.text.startsWith("微 信"))
  .map((item) => item.text.startsWith("包 含") ? line("包 含 ： 城 胜 （ 微 信 号 ： wakeup2829)", 136, 238, 309, 251) : item);
assert.notEqual(resolveWechatSearchResultObservation(observe(memberOnly), byId("wakeup2829")).status, "selected",
  "an ID inside a group-member line is never clicked");
// A name search without a caption: the strict rules still refuse (search-r022), but the one
// row that is exactly the name is clicked rather than pressing Enter on whatever comes first
// (1.2.73, 2026-11-07). The opened chat title is still checked.
const captionlessName = resolveWechatSearchResultObservation(observe([line("甲 乙", 136, 118, 170, 131)]), byName("甲乙"));
assert.equal(captionlessName.mode, "name_prefix_visual");
assert.equal(captionlessName.diagnostics.prior_rule_id, "search-r022");

// Name search: the name row under 联系人, with one OCR-misread character allowed
// only for names of three or more characters; the chat title is checked later.
const nameLines = [line("联 系 人", 92, 83, 140, 95), line("李 明 远", 136, 118, 190, 131),
  line("群 聊", 92, 179, 116, 191), line("包 含 ： 李 明 远", 136, 213, 260, 227)];
const byNameFound = resolveWechatSearchResultObservation(observe(nameLines), byName("李明远"));
assert.equal(byNameFound.mode, "sectioned_name_visual", JSON.stringify(byNameFound));
const misread = nameLines.map((item) => item.text === "李 明 远" ? line("李 明 运", 136, 118, 190, 131) : item);
assert.equal(resolveWechatSearchResultObservation(observe(misread), byName("李明远")).status, "selected");
const twoChar = [line("联 系 人", 92, 83, 140, 95), line("王 城", 136, 118, 170, 131)];
assert.notEqual(resolveWechatSearchResultObservation(observe(twoChar), byName("王成")).status, "selected",
  "two-character names must match exactly");
const twoNames = [...nameLines, line("李 明 远", 136, 150, 190, 163)];
assert.equal(resolveWechatSearchResultObservation(observe(twoNames), byName("李明远")).rule_id, "search-r021");

// Customer 4.2.0.8 (2026-11-04, 1.2.51): the popup ended with "搜索网络结果" but
// no caption was read; every WeChat-ID hit became search-r015.
// The driver reports word positions; the label word starts in the label column (62 at 96 DPI).
const networkRow = { ...line("搜索网络结果", 118, 262, 220, 276), words: [{ text: "搜索网络结果", left: 118, right: 220 }] };
const withNetworkRow = (lines) => ({ ...observe(lines), webSearchCandidates: [networkRow], webSearchTop: 262 });
// A local result and the same query echoed beside a network lookup are not namesakes.
for (const dpi of [96, 120, 192]) {
  const scale = n => Math.round(n * dpi / 96);
  const box = (text, x, y, width) => line(text, scale(x), scale(y), scale(x + width), scale(y + 12));
  const name = "示例甲";
  const header = box("最常使用", 36, 20, 47);
  const contact = box(name, 81, 66, 29);
  const more = { ...box("更多", 36, 116, 23), words: [{ text: "更多", left: scale(36) }] };
  const label = box("网络查找微信号：", 81, 161, 101);
  const echo = box(name, 193, 162, 29);
  const web = { ...box("搜索网络结果", 62, 212, 72), words: [{ text: "搜索网络结果", left: scale(62) }] };
  const rect = { left: 0, top: 0, right: scale(368), bottom: scale(494) };
  const resolve = (...rows) => resolveWechatSearchResultObservation({ ...observe([header, ...rows]),
    popupDpi: dpi, cropBounds: rect, popupBounds: rect, webSearchCandidates: [web] }, byName(name));
  assert.equal(resolve(contact, more, label, echo).candidate?.y, contact.y);
  assert.equal(resolve(contact, more, box(label.text + name, 81, 161, 141)).candidate?.y, contact.y);
  assert.equal(resolve(contact, box(name, 81, 90, 29), more, label, echo).rule_id, "search-r021");
  assert.notEqual(resolve(contact, box("查看全部（5）", 36, 91, 84), more, label, echo).status, "selected");
  assert.notEqual(resolve(more, label, echo).status, "selected");
  assert.notEqual(resolve(contact, label, echo).status, "selected");
  assert.notEqual(resolve(contact, more, label, { ...echo, top: scale(186), bottom: scale(198), y: scale(192) }).status, "selected");
  assert.notEqual(resolve({ ...contact, text: "示例乙" }, more, label, echo).status, "selected");
}
const networkNoCaption = resolveWechatSearchResultObservation(withNetworkRow(noHeader), byId("wakeup2829"));
assert.equal(networkNoCaption.mode, "sectioned_wechat_id_visual", JSON.stringify(networkNoCaption));
assert.notEqual(resolveWechatSearchResultObservation(withNetworkRow(memberOnly), byId("wakeup2829")).status, "selected",
  "with the network row too, an ID only in a group-member line is never clicked");

// Customer 4.2.0.8 capture (2026-11-04, contact "测试客户", ID Abc12345678): OCR read
// neither the name nor the caption; avatar specks joined the ID line, which so
// starts in the caption column; "搜索网络结果" came back as 5 characters. Box
// positions are the field passport's. The 1.2.52 caption rule refused it (r022).
const word = (text, left, right) => ({ text, left, right });
const fieldLines = [
  { ...line("· 微 信 号 ： Abc12345678", 93, 139, 254, 154),
    words: [word("·", 93, 99), word("微", 136, 147), word("信", 148, 159), word("号", 160, 171), word("：", 172, 177), word("Abc12345678", 178, 254)] },
  { ...line("搜 索 网 络 结", 117, 176, 188, 188), words: [word("搜索网络结", 117, 188)] },
  line("2", 92, 204, 104, 217),
  { ...line("Abc12345678", 112, 208, 187, 220), words: [word("Abc12345678", 112, 187)] },
  line("i", 398, 209, 420, 222)
];
const fieldFound = resolveWechatSearchResultObservation(observe(fieldLines), { query: "Abc12345678", expectedName: "测试客户", queryType: "wechat_id" });
assert.equal(fieldFound.mode, "sectioned_wechat_id_visual", JSON.stringify(fieldFound));
assert.ok(fieldFound.candidate.y > 139 && fieldFound.candidate.y < 160, "the click lands on the contact's ID line");

// Customer 4.2 (2026-11-07, 1.2.69; ID and name below are stand-ins): one contact listed, but the
// "🔍 ABC1234" suggestion row had no info icon beside it, so it was taken for an
// unknown caption (search-r022) and the contact was skipped. Box positions are the
// field capsule's; the ID line carried one extra OCR character.
const echoPopup = { left: 56, top: 64, right: 424, bottom: 258 };
const echoLines = [
  line("测 试 甲", 138, 112, 176, 126),
  line("微 信 号 ： ABC1234 .", 137, 137, 228, 152),
  { ...line("搜 索 网 络 结", 116, 172, 188, 186), words: [word("搜索网络结", 116, 188)] },
  line("ABC1234", 111, 204, 158, 216)
];
const echoObserve = { ...observe(echoLines), popupBounds: echoPopup, cropBounds: echoPopup };
const echoFound = resolveWechatSearchResultObservation(echoObserve, { query: "ABC1234", expectedName: "测试甲", queryType: "wechat_id" });
assert.equal(echoFound.mode, "sectioned_wechat_id_visual", JSON.stringify(echoFound));
assert.ok(echoFound.candidate.y > 137 && echoFound.candidate.y < 152, "the click lands on the contact's ID line");
// The suggestion row alone (no contact) is still not a contact: name fallback runs next.
const echoOnly = resolveWechatSearchResultObservation({ ...echoObserve, visualCandidates: echoLines.filter((item) => !item.text.startsWith("微")) },
  { query: "ABC1234", expectedName: "测试甲", queryType: "wechat_id" });
assert.notEqual(echoOnly.status, "selected");
// An ID one digit off is never taken as the exact ID. Since 2026-11-15 (user decision) the
// single listed row is opened as a near-ID result, so the chat title (测试甲) must match
// before anything is sent; a really different account fails there.
const otherId = resolveWechatSearchResultObservation({ ...echoObserve, visualCandidates: echoLines.map((item) => item.text.startsWith("微") ? line("微 信 号 ： ABC1235", 137, 137, 228, 152) : item) },
  { query: "ABC1234", expectedName: "测试甲", queryType: "wechat_id" });
assert.notEqual(otherId.mode, "sectioned_wechat_id_visual");
assert.equal(otherId.mode, "sectioned_wechat_id_near");
assert.equal(isVerifiedWechatSearchResultMode(otherId.mode), false);

// WeChat 4.1 popups with the network row keep their original rules.
const legacy = resolveWechatSearchResultObservation({ ...observe(realLines()),
  webSearchCandidates: [line("搜索网络结果", 118, 262, 220, 276)], webSearchTop: 262 }, byId("wakeup2829"));
assert.notEqual(legacy.mode, "sectioned_wechat_id_visual", "the 4.2 path is used only without a network row");

// Name search, long name with a dash (dev machine 4.2.0.13, 2026-11-07; text below is a
// stand-in, positions are the real OCR boxes): the row reads the dash as "一" and is cut
// off ("“." for the ellipsis), and no caption is read. Enter used to open the first result,
// which on the customer computer was another chat. The one row that begins the name is clicked.
{
  const prefixPopup = { left: 56, top: 63, right: 424, bottom: 257 };
  const networkRow = { ...line("搜 索 网 络 结 果", 118, 178, 190, 190), words: [word("搜索网络结果", 118, 190)] };
  const contactRow = line("示 例 公 司 扫 地 机 一 张 三 13800001 “ .", 136, 130, 343, 143);
  const echoRow = line("Q 示 例 公 司 扫 地 机 · 张 三 13800001238", 94, 208, 304, 222);
  const prefixObserve = (lines) => ({ ...observe(lines), popupBounds: prefixPopup, cropBounds: prefixPopup,
    webSearchCandidates: [networkRow], webSearchTop: 178 });
  const byLongName = { query: "示例公司扫地机-张三13800001234", expectedName: "示例公司扫地机-张三13800001234", queryType: "name_fallback" };
  const prefixFound = resolveWechatSearchResultObservation(prefixObserve([contactRow, echoRow, line("G)", 368, 128, 383, 142)]), byLongName);
  assert.equal(prefixFound.mode, "name_prefix_visual", JSON.stringify(prefixFound));
  assert.ok(prefixFound.candidate.y > 128 && prefixFound.candidate.y < 145, "the contact row, not the search suggestion");
  // The search suggestion alone is never clicked.
  assert.notEqual(resolveWechatSearchResultObservation(prefixObserve([echoRow]), byLongName).status, "selected");
  // Two rows that both begin the name: never guess.
  const second = line("示 例 公 司 扫 地 机 - 张 三 13800001 …", 136, 150, 343, 163);
  assert.notEqual(resolveWechatSearchResultObservation(prefixObserve([contactRow, second, echoRow]), byLongName).status, "selected");
  // A different name, or a short name that is only similar, is not clicked.
  assert.notEqual(resolveWechatSearchResultObservation(prefixObserve([line("示 例 工 厂 扫 地 机 一 李 四 13800001", 136, 130, 343, 143), echoRow]), byLongName).status, "selected");
  assert.notEqual(resolveWechatSearchResultObservation(prefixObserve([line("张 三 丰", 136, 130, 200, 143)]),
    { query: "张三", expectedName: "张三", queryType: "name_fallback" }).status, "selected");
  // WeChat-ID searches keep their own rules.
  assert.notEqual(resolveWechatSearchResultObservation(prefixObserve([contactRow, echoRow]), { ...byLongName, queryType: "wechat_id" }).mode, "name_prefix_visual");
}

// Sanitized field-layout regressions (Batch 2, Release Train 1.4.41):
// 1. 200% DPI contact card with 2-line name + exact WeChat ID above 群聊 and misread 八搜索网络结果 (was search-r019).
{
  const popup = { left: 206, top: 138, right: 942, bottom: 1522 };
  const s = (n) => Math.round(n * 2);
  const w = (text, left) => ({ text, left });
  const lines = [
    line("联系人", popup.left + s(36), 178, popup.left + s(80), 204),
    line("示例", popup.left + s(87), 254, popup.left + s(130), 270),
    line("公司客户", popup.left + s(87), 270, popup.left + s(180), 286),
    line("微信号：Abc123456789012", popup.left + s(87), 310, popup.left + s(320), 340),
    line("群聊", popup.left + s(36), 390, popup.left + s(70), 417),
    line("示例群聊一", popup.left + s(96), 466, popup.left + s(280), 498),
    line("包含：微信号Abc123456789012", popup.left + s(51), 521, popup.left + s(350), 552),
    { ...line("八搜索网络结果", popup.left + s(39), 742, popup.left + s(180), 769), words: [w("八", popup.left + s(39)), w("搜", popup.left + s(62)), w("索", popup.left + s(76)), w("网", popup.left + s(91)), w("络", popup.left + s(104)), w("结", popup.left + s(118)), w("果", popup.left + s(132))] }
  ];
  const res = resolveWechatSearchResultObservation({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup", popupBounds: popup, popupDpi: 192, cropBounds: popup, visualCandidates: lines, webSearchCandidates: [] },
    { query: "Abc123456789012", expectedName: "示例客户", queryType: "wechat_id" });
  assert.equal(res.status, "selected", JSON.stringify(res));
  assert.equal(res.mode, "exact_wechat_id_visual", JSON.stringify(res));
  assert.ok(res.candidate.y >= 310 && res.candidate.y <= 340);
}
// 2. 125% DPI popup with 最常使用 -> col=68 contact row -> 更多 -> 网络查找微信号 -> 〕搜索网络结果 (wechat_id must not trip search-r024).
{
  const popup = { left: 69, top: 80, right: 529, bottom: 443 };
  const s = (n) => Math.round(n * 120 / 96);
  const w = (text, col) => ({ text, left: popup.left + s(col) });
  const lines = [
    line("最常使用", popup.left + s(36), 104, popup.left + s(84), 118),
    line("示例客户甲", popup.left + s(68), 162, popup.left + s(156), 181),
    line("更多", popup.left + s(36), 224, popup.left + s(60), 238),
    line("网络查找微信号：wx_sample", popup.left + s(80.8), 280, popup.left + s(270), 301)
  ];
  const web = [{ ...line("〕搜索网络结果", popup.left + s(36), 344, popup.left + s(140), 358), words: [w("〕", 36), w("搜", 61.6), w("索", 74.4), w("网", 87.2), w("络", 98.4), w("结", 109.6), w("果", 122.4)] }];
  const res = resolveWechatSearchResultObservation({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup", popupBounds: popup, popupDpi: 120, cropBounds: popup, visualCandidates: lines, webSearchCandidates: web },
    { query: "wx_sample", expectedName: "示例客户甲", queryType: "wechat_id" });
  assert.notEqual(res.rule_id, "search-r024", JSON.stringify(res));
}
// 3. Sectioned popup (web=[]) with 联系人 -> 2-line local contact -> 更多 -> 网络查找微信号 (name_fallback must not trip search-r024).
{
  const popup = { left: 56, top: 64, right: 424, bottom: 724 };
  const lines = [
    line("联系人", popup.left + 36, 82, popup.left + 80, 96),
    line("王经理", popup.left + 72, 119, popup.left + 162, 134),
    line("微信号：wx_wang01", popup.left + 73, 144, popup.left + 190, 156),
    line("更多", popup.left + 32, 248, popup.left + 56, 259),
    line("网络查找微信号：", popup.left + 78, 290, popup.left + 180, 306),
    line("王经理", popup.left + 189, 290, popup.left + 210, 302)
  ];
  const res = resolveWechatSearchResultObservation({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup", popupBounds: popup, popupDpi: 96, cropBounds: popup, visualCandidates: lines, webSearchCandidates: [] },
    { query: "王经理", expectedName: "王经理", queryType: "name_fallback" });
  assert.equal(res.status, "selected", JSON.stringify(res));
  assert.equal(res.mode, "sectioned_name_visual", JSON.stringify(res));
  assert.notEqual(res.rule_id, "search-r024");
}
// 4. Two 1-char-apart contacts (王经理 vs 李经理) and two exact namesakes both remain conservatively search-r021 (never risk wrong customer).
{
  const popup = { left: 56, top: 64, right: 424, bottom: 400 };
  const baseLines = [
    line("联系人", popup.left + 36, 82, popup.left + 80, 96),
    line("王经理", popup.left + 80, 120, popup.left + 140, 136)
  ];
  const withNeighbor = resolveWechatSearchResultObservation({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup", popupBounds: popup, popupDpi: 96, cropBounds: popup,
    visualCandidates: [...baseLines, line("李经理", popup.left + 80, 165, popup.left + 140, 181)], webSearchCandidates: [] },
    { query: "王经理", expectedName: "王经理", queryType: "name_fallback" });
  assert.equal(withNeighbor.rule_id, "search-r021", JSON.stringify(withNeighbor));
  const withExactTwin = resolveWechatSearchResultObservation({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup", popupBounds: popup, popupDpi: 96, cropBounds: popup,
    visualCandidates: [...baseLines, line("王经理", popup.left + 80, 165, popup.left + 140, 181)], webSearchCandidates: [] },
    { query: "王经理", expectedName: "王经理", queryType: "name_fallback" });
  assert.equal(withExactTwin.rule_id, "search-r021", JSON.stringify(withExactTwin));
}
// 5. Empty WeChat-ID query or folded-only ID mismatch must never return verified exact_wechat_id_visual.
{
  const popup = { left: 206, top: 138, right: 942, bottom: 1522 };
  const s = (n) => Math.round(n * 2);
  const w = (text, left) => ({ text, left });
  const lines = [
    line("联系人", popup.left + s(36), 178, popup.left + s(80), 204),
    line("示例", popup.left + s(87), 254, popup.left + s(130), 270),
    line("公司客户", popup.left + s(87), 270, popup.left + s(180), 286),
    line("微信号：Abc1234567890l2", popup.left + s(87), 310, popup.left + s(320), 340),
    line("群聊", popup.left + s(36), 390, popup.left + s(70), 417),
    { ...line("八搜索网络结果", popup.left + s(39), 742, popup.left + s(180), 769), words: [w("八", popup.left + s(39)), w("搜", popup.left + s(62)), w("索", popup.left + s(76)), w("网", popup.left + s(91)), w("络", popup.left + s(104)), w("结", popup.left + s(118)), w("果", popup.left + s(132))] }
  ];
  const folded = resolveWechatSearchResultObservation({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup", popupBounds: popup, popupDpi: 192, cropBounds: popup, visualCandidates: lines, webSearchCandidates: [] },
    { query: "Abc123456789012", expectedName: "示例客户", queryType: "wechat_id" });
  assert.notEqual(folded.mode, "exact_wechat_id_visual", "folded l/1 match must require chat title check");
  assert.equal(isVerifiedWechatSearchResultMode(folded.mode), false);
}

console.log("WeChat 4.2 search popup self-check passed");

// Field 2026-11-19 (9 computers): a name whose row could not be read (emoji, symbols, a green
// highlight) was opened with Enter, and WeChat opened 搜一搜 instead of the contact. Now the first
// local row above the network rows is clicked by mouse; the chat title is still checked after.
{
  const { firstLocalRowFallback } = require("./wechat_search_result_resolver.cjs");
  const unread = observe([line("联 系 人", 92, 83, 140, 95), line("何 气 牛 财", 136, 118, 200, 131), line("搜 一 搜 何 气 生 财", 92, 179, 230, 191)]);
  const picked = firstLocalRowFallback(unread, byName("✳💰何气生财"), { status: "not_found", rule_id: "search-r015" });
  assert.equal(picked?.mode, "name_first_local_row"); assert.ok(picked.candidate.y > 95 && picked.candidate.y < 179, "the contact row, never 搜一搜");
  // Field 47d2578f (2026-11-24): a short box at the row's right end, 2 px above the name, was
  // pressed instead of the name and WeChat did not open the chat. The name's own line is pressed.
  const rightEndBox = observe([line("联 系 人", 92, 83, 140, 95), line("1 3 8 0 0 0 0 2 2 2 2 王", 136, 130, 240, 144),
    line("A i", 368, 128, 383, 143), line("搜 索 网 络 结 果", 92, 180, 200, 191)]);
  const name = firstLocalRowFallback(rightEndBox, byName("13800002222王"), { status: "not_found", rule_id: "search-r015" });
  assert.equal(name?.mode, "name_first_local_row");
  assert.deepEqual([name.candidate.left, name.candidate.right, name.candidate.x], [136, 240, 188], "the name, not the row's right end");
  // Real dropdown of the test account (2026-11-24): the name equals the query and stays the row's line.
  const realRow = observe([line("常 便 用", 104, 82, 139, 94), line("城 胜 [ 呲 牙 ]", 136, 130, 200, 143), line("群 聊", 92, 178, 116, 190),
    line("i 局 2", 400, 348, 424, 361), line("搜 索 网 络 结 果", 118, 438, 190, 450)]);
  const real = firstLocalRowFallback(realRow, byName("城胜[呲牙]"), { status: "not_found", rule_id: "search-r015" });
  assert.deepEqual([real?.candidate.left, real?.candidate.x, real?.candidate.y], [136, 168, 137]);
  // Only the ⓘ left in the row (the name unread): nothing is pressed rather than the info button.
  const onlyInfo = observe([line("联 系 人", 92, 83, 140, 95), line("A i", 368, 128, 383, 143), line("搜 索 网 络 结 果", 92, 180, 200, 191)]);
  assert.equal(firstLocalRowFallback(onlyInfo, byName("13800002222王"), { status: "not_found", rule_id: "search-r015" }), null);
  // Only network rows: nothing is clicked.
  const networkOnly = observe([line("搜 一 搜 何 气 生 财", 92, 118, 230, 131), line("搜 索 网 络 结 果", 92, 150, 200, 163)]);
  assert.equal(firstLocalRowFallback(networkOnly, byName("何气生财"), { status: "not_found", rule_id: "search-r015" }), null);
  // Only a group: nothing is clicked.
  const groupFirst = observe([line("群 聊", 92, 83, 116, 95), line("何 气 生 财 的 群", 136, 118, 220, 131)]);
  assert.equal(firstLocalRowFallback(groupFirst, byName("何气生财"), { status: "not_found", rule_id: "search-r015" }), null);
  // WeChat-ID searches and other rules never take this path.
  assert.equal(firstLocalRowFallback(unread, byId("wakeup2829"), { status: "not_found", rule_id: "search-r015" }), null);
  assert.equal(firstLocalRowFallback(unread, byName("何气生财"), { status: "unverified", rule_id: "search-r021" }), null);
  console.log("first local row instead of Enter: contact row clicked, network-only and group-only refused");
}
// Review 2026-11-19: the "🔍 <query>" echo row is never clicked; after an unconfirmed WeChat ID no namesake is guessed;
// names lose only emoji, keeping ①、™ as written.
{
  const { firstLocalRowFallback } = require("./wechat_search_result_resolver.cjs");
  const echoOnly = observe([line("Q 何 气 生 财", 66, 118, 200, 131), line("搜 索 网 络 结 果", 92, 150, 200, 163)]);
  assert.equal(firstLocalRowFallback(echoOnly, byName("何气生财"), { status: "not_found", rule_id: "search-r015" }), null, "the echo row opens 搜一搜");
  const contactAndEcho = observe([line("何 气 牛 财", 136, 100, 200, 113), line("Q 何 气 生 财", 66, 140, 200, 153)]);
  assert.equal(firstLocalRowFallback(contactAndEcho, byName("何气生财"), { status: "not_found", rule_id: "search-r015" })?.candidate.y, 107);
  assert.equal(firstLocalRowFallback(contactAndEcho, byName("何气生财"), { status: "not_found", rule_id: "search-r015" }, "wechat_id_unverified"), null,
    "after an unconfirmed WeChat ID only an exactly read name may be clicked");
  const { searchableName } = require("./state_machine.cjs");
  assert.deepEqual(["✳💰何气生财", "李🌸小花", "王总①", "张三™", "🌸🌸"].map(searchableName), ["何气生财", "李小花", "王总①", "张三™", "🌸🌸"]);
  // WeChat emoji codes are typed as nothing (the search finds nobody with "[呲牙]" in it); too short keeps it.
  assert.deepEqual(["测试[呲牙]", "[玫瑰]王总[Smile]", "Tom[Facepalm]", "李[强]", "[重要]张总", "[VIP]客户甲"].map(searchableName),
    ["测试", "王总", "Tom", "李[强]", "[重要]张总", "[VIP]客户甲"], "only real WeChat emoji codes are left out; remark tags stay");
  console.log("echo row, namesake guard and name cleaning passed");
}

// Empirical 1.4.0 search field regressions (passports 587676e9, 02441731, 1909651e, 86331f7f).
{
  const { firstLocalRowFallback } = require("./wechat_search_result_resolver.cjs");
  const withCenter = (item) => ({ ...item, x: Math.round((item.left + item.right) / 2), y: Math.round((item.top + item.bottom) / 2) });
  // 1. 587676e9: DPI=192, avatar glyph '氐@col=49' glued onto truncated long name with trailing '一' ('…').
  const p587 = {
    captureSource: "popup",
    ocrOk: true,
    popupDpi: 192,
    popupBounds: { left: 110, top: 126, right: 846, bottom: 514 },
    cropBounds: { left: 110, top: 126, right: 846, bottom: 514 },
    uiaCandidates: [],
    visualCandidates: [
      withCenter({
        text: "联 系 人",
        left: 182, top: 165, right: 254, bottom: 188,
        words: [
          { text: "联", left: 182, top: 165, right: 206, bottom: 188 },
          { text: "系", left: 206, top: 165, right: 230, bottom: 188 },
          { text: "人", left: 231, top: 165, right: 254, bottom: 188 }
        ]
      }),
      withCenter({
        text: "氐 康 诚 ， 智 慧 城 市 北 京 重 点 ， 声 讯 一",
        left: 208, top: 252, right: 681, bottom: 285,
        words: [
          { text: "氐", left: 208, top: 252, right: 238, bottom: 285 },
          { text: "康", left: 270, top: 257, right: 298, bottom: 285 },
          { text: "诚", left: 298, top: 257, right: 326, bottom: 285 },
          { text: "，", left: 330, top: 262, right: 342, bottom: 285 },
          { text: "智", left: 355, top: 257, right: 382, bottom: 285 },
          { text: "慧", left: 383, top: 257, right: 410, bottom: 285 },
          { text: "城", left: 410, top: 257, right: 438, bottom: 285 },
          { text: "市", left: 439, top: 257, right: 466, bottom: 285 },
          { text: "北", left: 466, top: 257, right: 494, bottom: 285 },
          { text: "京", left: 495, top: 257, right: 522, bottom: 285 },
          { text: "重", left: 522, top: 257, right: 550, bottom: 285 },
          { text: "点", left: 551, top: 257, right: 578, bottom: 285 },
          { text: "，", left: 582, top: 262, right: 594, bottom: 285 },
          { text: "声", left: 607, top: 257, right: 634, bottom: 285 },
          { text: "讯", left: 634, top: 257, right: 662, bottom: 285 },
          { text: "一", left: 664, top: 262, right: 681, bottom: 285 }
        ]
      })
    ]
  };
  const r587 = resolveWechatSearchResultObservation(p587, {
    query: "康诚，智慧城市北京重点，声讯电子", expectedName: "康诚，智慧城市北京重点，声讯电子", queryType: "name_fallback"
  });
  assert.equal(r587.status, "selected");
  assert.equal(r587.mode, "name_prefix_visual");

  // 2. 02441731: Contacts section with web search + avatar-glued 1-char Han misread ('江原' vs '江厦').
  const p024 = {
    captureSource: "popup",
    ocrOk: true,
    popupDpi: 120,
    popupBounds: { left: 69, top: 80, right: 529, bottom: 323 },
    cropBounds: { left: 69, top: 80, right: 529, bottom: 323 },
    uiaCandidates: [],
    visualCandidates: [
      withCenter({
        text: "联 系 人",
        left: 114, top: 104, right: 159, bottom: 118,
        words: [{ text: "联系人", left: 114, top: 104, right: 159, bottom: 118 }]
      }),
      withCenter({
        text: "画 江 原 机 电 韦 总 （ 洗 地 机 ）",
        left: 116, top: 160, right: 350, bottom: 181,
        words: [
          { text: "画", left: 116, top: 160, right: 138, bottom: 181 },
          { text: "江原机电韦总（洗地机）", left: 169, top: 162, right: 350, bottom: 180 }
        ]
      }),
      withCenter({
        text: "八 搜 索 网 络 结 果",
        left: 114, top: 224, right: 236, bottom: 238,
        words: [
          { text: "八", left: 114, top: 224, right: 128, bottom: 238 },
          { text: "搜索", left: 146, top: 224, right: 176, bottom: 238 },
          { text: "网络", left: 176, top: 224, right: 206, bottom: 238 },
          { text: "结果", left: 206, top: 224, right: 236, bottom: 238 }
        ]
      })
    ]
  };
  const r024 = resolveWechatSearchResultObservation(p024, {
    query: "江厦机电韦总（洗地机）", expectedName: "江厦机电韦总（洗地机）", queryType: "name_fallback"
  });
  assert.equal(r024.status, "selected");
  assert.equal(r024.mode, "exact_name_contact_section_visual");

  // 3. 1909651e: dash read as '一' + single Han radical split ('斌' -> '文武') in Contacts section.
  const p190 = {
    captureSource: "popup",
    ocrOk: true,
    popupDpi: 192,
    popupBounds: { left: 110, top: 126, right: 846, bottom: 514 },
    cropBounds: { left: 110, top: 126, right: 846, bottom: 514 },
    uiaCandidates: [],
    visualCandidates: [
      withCenter({ text: "联 系 人", left: 182, top: 165, right: 254, bottom: 188, words: [{ text: "联系人", left: 182, top: 165, right: 254, bottom: 188 }] }),
      withCenter({ text: "丹 东 用 友 软 件 一 郭 永 文 武", left: 270, top: 257, right: 558, bottom: 285, words: [{ text: "丹东用友软件一郭永文武", left: 270, top: 257, right: 558, bottom: 285 }] }),
      withCenter({ text: "八 搜 索 网 络 结 果", left: 184, top: 356, right: 378, bottom: 380, words: [{ text: "八", left: 184, top: 356, right: 200, bottom: 380 }, { text: "搜索", left: 234, top: 356, right: 280, bottom: 380 }, { text: "网络", left: 280, top: 356, right: 330, bottom: 380 }, { text: "结果", left: 330, top: 356, right: 378, bottom: 380 }] })
    ]
  };
  const r190 = resolveWechatSearchResultObservation(p190, {
    query: "丹东用友软件---郭永斌", expectedName: "丹东用友软件---郭永斌", queryType: "name_fallback"
  });
  assert.equal(r190.status, "selected");
  assert.equal(r190.mode, "exact_name_contact_section_visual");

  // 4. 86331f7f: symbol name whose row glues avatar glyph '一@col=36' above 群聊.
  const p863 = {
    captureSource: "popup",
    ocrOk: true,
    popupDpi: 120,
    popupBounds: { left: 69, top: 80, right: 529, bottom: 523 },
    cropBounds: { left: 69, top: 80, right: 529, bottom: 523 },
    uiaCandidates: [],
    visualCandidates: [
      withCenter({
        text: "一 *o 囗",
        left: 114, top: 163, right: 230, bottom: 180,
        words: [
          { text: "一", left: 114, top: 163, right: 126, bottom: 177 },
          { text: "*o", left: 171, top: 163, right: 196, bottom: 177 },
          { text: "囗", left: 221, top: 163, right: 230, bottom: 177 }
        ]
      }),
      withCenter({ text: "群 聊", left: 114, top: 225, right: 143, bottom: 238, words: [{ text: "群聊", left: 114, top: 225, right: 143, bottom: 238 }] })
    ]
  };
  const r863Strict = resolveWechatSearchResultObservation(p863, { query: "ༀོༀོ", expectedName: "ༀོༀོ", queryType: "name_fallback" });
  const r863Fb = firstLocalRowFallback(p863, { query: "ༀོༀོ", expectedName: "ༀོༀོ", queryType: "name_fallback" }, r863Strict, "wechat_id_empty");
  assert.equal(r863Fb?.status, "selected");
  assert.equal(r863Fb?.mode, "name_first_local_row");
  assert.ok(r863Fb.candidate.y < 225, "selects contact row above 群聊");

  // 5. Negative safety guards: digits, Latin, short names, and short trailing-'一' prefixes MUST stay rejected.
  const negDigit = structuredClone(p024);
  negDigit.visualCandidates[1] = withCenter({ text: "北 京 王 总 18600001", left: 169, top: 162, right: 350, bottom: 180, words: [{ text: "北京王总18600001", left: 169, top: 162, right: 350, bottom: 180 }] });
  assert.equal(resolveWechatSearchResultObservation(negDigit, { query: "北京王总18600002", expectedName: "北京王总18600002", queryType: "name_fallback" }).rule_id, "search-r015");
  const negLatin = structuredClone(p024);
  negLatin.visualCandidates[1] = withCenter({ text: "丹 东 用 友 软 件 A 郭 永 斌", left: 169, top: 162, right: 350, bottom: 180, words: [{ text: "丹东用友软件A郭永斌", left: 169, top: 162, right: 350, bottom: 180 }] });
  assert.equal(resolveWechatSearchResultObservation(negLatin, { query: "丹东用友软件B郭永斌", expectedName: "丹东用友软件B郭永斌", queryType: "name_fallback" }).rule_id, "search-r015");
  const negShort = structuredClone(p024);
  negShort.visualCandidates[1] = withCenter({ text: "张 三", left: 169, top: 162, right: 220, bottom: 180, words: [{ text: "张三", left: 169, top: 162, right: 220, bottom: 180 }] });
  assert.equal(resolveWechatSearchResultObservation(negShort, { query: "张四", expectedName: "张四", queryType: "name_fallback" }).rule_id, "search-r015");
  const negShortPrefix = structuredClone(p587);
  negShortPrefix.visualCandidates[1] = withCenter({ text: "康 诚 智 慧 城 市 一", left: 270, top: 257, right: 450, bottom: 285, words: [{ text: "康诚智慧城市一", left: 270, top: 257, right: 450, bottom: 285 }] });
  assert.equal(resolveWechatSearchResultObservation(negShortPrefix, { query: "康诚智慧城市北京重点", expectedName: "康诚智慧城市北京重点", queryType: "name_fallback" }).status, "not_found");
  console.log("1.4.0 empirical search regressions + strict digit/Latin/short-prefix guards passed");
}
