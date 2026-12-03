"use strict";
// The profile card as 浩阳's computer showed it (1.3.96, 2026-12-03; frames of 清理无效好友): long names and 微信号
// wrap, and Windows' OCR reads 1 as l. Runs the script's own card functions in PowerShell on those layouts.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { VISUAL_DELETE_SCRIPT } = require("./wechat_delete_contact_visual.cjs");

const take = (name) => {
  const source = VISUAL_DELETE_SCRIPT.replace(/\r\n/g, "\n");
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `${name} is present`);
  const lineEnd = source.indexOf("\n", start + 1);
  // A one-line function ends on its own line; a longer one at the first "}" alone at the start of a line.
  const end = source.slice(start + 1, lineEnd).trimEnd().endsWith("}") ? lineEnd : source.indexOf("\n}", start + 1) + 2;
  return source.slice(start + 1, end);
};
const line = (text, left, top, height = 20) => `@{ text = '${text.replace(/'/g, "''")}'; left = ${left}; top = ${top}; bottom = ${top + height}; right = ${left + 200} }`;
const cases = {
  // 长沙骏晴t8杨高见15116497065: the name on two lines, the 微信号 wxid_h09coiiaj8gw22 with its 22 below.
  wrapped: [line("长沙骏晴t8杨高见", 1281, 153), line("15116497065", 1281, 180), line("昵称：杨高见15116497065", 1281, 212, 16),
    line("微信号：wxid_h09coiiaj8gw", 1281, 234, 16), line("22", 1341, 254, 16), line("地区：湖南长沙", 1281, 275, 16)],
  // 连云港港口集团LT590吴 with the person icon read as one more character at its end.
  icon: [line("连云港港口集团LT", 1281, 153), line("590吴&", 1281, 180)],
  // The name on one line (雅颂居T7刘工), and a card of somebody else.
  single: [line("雅颂居T7刘工", 1281, 153), line("微信号：lkl3702070643", 1281, 216, 16)],
  // The nickname line right below the name, its colon not read.
  nickname: [line("雅颂居T7刘工", 1281, 153), line("昵称芳成", 1281, 176, 16)],
  // Two lines far apart are not one name.
  apart: [line("长沙骏晴t8杨高见", 1281, 153), line("15116497065", 1281, 300)],
};
const script = [
  take("Fold"), take("Core"), take("Test-NameOnCard"), take("Get-IdTail"), take("Get-IdShape"),
  ...Object.entries(cases).map(([key, lines]) => `$${key} = @(${lines.join(", ")})`),
  `$out = [ordered]@{
    wrapped = Test-NameOnCard $wrapped (Core '长沙骏晴t8杨高见15116497065')
    wrappedHalf = Test-NameOnCard $wrapped (Core '长沙骏晴t8杨高见')
    icon = Test-NameOnCard $icon (Core '连云港港口集团LT590吴')
    single = Test-NameOnCard $single (Core '雅颂居T7刘工')
    nickname = Test-NameOnCard $nickname (Core '雅颂居T7刘工')
    other = Test-NameOnCard $single (Core '雅颂居T7王工')
    apart = Test-NameOnCard $apart (Core '长沙骏晴t8杨高见15116497065')
    short = Test-NameOnCard $single (Core '嫔@^_^')
    tail = Get-IdTail $wrapped ($wrapped | Where-Object { $_.text -like '微信号*' })
    noTail = Get-IdTail $single ($single | Where-Object { $_.text -like '微信号*' })
    shape = (Get-IdShape 'lkl3702070643') -eq (Get-IdShape 'lk13702070643')
    shapeOther = (Get-IdShape 'lkl3702070644') -eq (Get-IdShape 'lk13702070643')
    shapeShort = (Get-IdShape 'lk1370207064') -eq (Get-IdShape 'lk13702070643')
    confirmQuote = (Fold '删除"嫔@^_^"?') -match '^删除["“”＂]'
  }
  $out | ConvertTo-Json -Compress`
].join("\n");
const file = path.join(os.tmpdir(), `card-check-${process.pid}.ps1`);
fs.writeFileSync(file, "\ufeff" + script, "utf8");
const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8" });
fs.rmSync(file, { force: true });
assert.equal(run.status, 0, run.stderr);
const out = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
assert.equal(out.wrapped, true, "a name wrapped onto two lines is read as one");
assert.equal(out.wrappedHalf, false, "half of a wrapped name is not the name");
assert.equal(out.icon, true, "the person icon read at the end of a wrapped name is allowed, as on one line");
assert.equal(out.single, true);
assert.equal(out.nickname, true, "a label line below the name (colon not read) does not continue it");
assert.equal(out.other, false, "another name is never taken");
assert.equal(out.apart, false, "lines far apart are not joined");
assert.equal(out.short, false, "a name of symbols is never confirmed by its text");
assert.equal(out.tail, "22", "the end of a wrapped 微信号 is joined");
assert.equal(out.noTail, "", "nothing below the 微信号 line: nothing joined");
assert.equal(out.shape, true, "1 read as l has the same shape");
assert.equal(out.shapeOther, false, "another digit is another 微信号");
assert.equal(out.shapeShort, false, "a 微信号 read short is not the same shape");
assert.equal(out.confirmQuote, true);
// The shape alone never decides: it counts only beside the name on the card.
assert.match(VISUAL_DELETE_SCRIPT, /\$idCheck\.same_shape = \[bool\]\(\$wechatId -and \$shownId -and \$nameShown -and/u);
// A name of symbols takes the confirm only from a window this run opened, after the card's 微信号 matched.
assert.match(VISUAL_DELETE_SCRIPT, /if \(\$short -and \$h -eq \$mainHwnd\) \{ continue \}/u);
assert.match(VISUAL_DELETE_SCRIPT, /if \(-not \$nameShown -and \$idCheck\.id_check_state -ne "matched"\) \{ Close-Opened; Out-Result \$false "profile" "chat_title_mismatch"/u);
// A search that opened nobody leaves its popup picture in the flight record, where a capsule collects it.
{
  const { saveSearchFrame } = require("./wechat_delete_contact.cjs");
  const { collectFlight, flightDirectory } = require("../../src/main/flight-recorder.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-frame-"));
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32)]).toString("base64");
  const at = new Date();
  const opened = { ok: false, reason: "exact_search_result_not_found", searchCapturePng: png, searchQuery: "长沙骏晴t8杨高见15116497065",
    diagnostics: { rule_id: "search-r015", candidate_count: 0, visual_candidate_count: 18, ocr_ok: true } };
  assert.equal(saveSearchFrame(opened, "name_fallback", { dir: flightDirectory(root), now: at }), true);
  const flight = collectFlight(root, { at: at.getTime() + 1000 });
  assert.deepEqual(flight.steps.map(step => step.step), ["cleanup.search"]);
  assert.deepEqual(flight.steps[0].note, { reason: "exact_search_result_not_found", searchRule: "search-r015", searchCandidates: 0, searchVisualCandidates: 18, searchOcrOk: true, searchQueryType: "name_fallback" });
  assert.equal(flight.steps[0].lossless, true);
  assert.ok(!JSON.stringify(flight.steps).includes("长沙"), "the query never goes into the note");
  assert.equal(saveSearchFrame({ ok: false }, "name", { dir: flightDirectory(root) }), false, "no picture, nothing written");
  assert.equal(saveSearchFrame(opened, "name", { dir: "" }), false, "off outside the internal profile");
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("wechat delete card self-check passed: wrapped names and 微信号, the person icon, 1/l shape beside the name, symbol names at the confirm");
