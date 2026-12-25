"use strict";
// The profile card as 浩阳's computer showed it (1.3.96, 2026-12-03; frames of 清理无效好友): long names and 微信号
// wrap, and Windows' OCR reads 1 as l. Runs the script's own card functions in PowerShell on those layouts.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const { VISUAL_DELETE_SCRIPT } = require("./wechat_delete_contact_visual.cjs");
const { FAILURE_EVIDENCE_SCRIPT } = require("./failure-evidence.cjs");

const take = (name) => {
  const source = VISUAL_DELETE_SCRIPT.replace(/\r\n/g, "\n");
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `${name} is present`);
  const lineEnd = source.indexOf("\n", start + 1);
  // A one-line function ends on its own line; a longer one at the first "}" alone at the start of a line.
  const end = source.slice(start + 1, lineEnd).trimEnd().endsWith("}") ? lineEnd : source.indexOf("\n}", start + 1) + 2;
  return source.slice(start + 1, end);
};
// Width as the card shows it: about one line height per character (third review: fixed 200 px boxes hid a case).
const line = (text, left, top, height = 20, width = Math.max(height, [...text].length * height)) => `@{ text = '${text.replace(/'/g, "''")}'; left = ${left}; top = ${top}; bottom = ${top + height}; right = ${left + width} }`;
const cases = {
  // 长沙骏晴t8杨高见15116497065: the name on two lines, the 微信号 wxid_h09coiiaj8gw22 with its 22 below.
  wrapped: [line("长沙骏晴t8杨高见", 1281, 153), line("15116497065", 1281, 180), line("昵称：杨高见15116497065", 1281, 212, 16),
    line("微信号：wxid_h09coiiaj8gw", 1281, 234, 16), line("22", 1341, 254, 16), line("地区：湖南长沙", 1281, 275, 16)],
  // 连云港港口集团LT590吴 with the person icon read as one more character at its end.
  icon: [line("连云港港口集团LT", 1281, 154), line("590吴&", 1283, 183), line("昵称：月满西", 1282, 215, 14), line("微信号：wxid_v6e5u25ycfn", 1281, 236, 16)],
  // 浩阳's frames as read: the chat list left of the card on the name's row, 昵称 misread as 坭称 / 日尼称.
  fieldWrapped: [line("长沙骏晴t8杨高见", 1281, 155, 19), line("长沙捘,」", 1097, 172, 15), line("15116497065", 1283, 183, 15),
    line("日尼称:杨见15116497065", 1282, 215, 14), line("找聊天「", 1107, 236, 16), line("微信号:wxidh09coiiaj8gw", 1281, 236, 16)],
  fieldMisread: [line("雅颂居T7刘工", 1281, 154, 18), line("坭称:芳成", 1282, 188, 14), line("微信号:lkl3702070643", 1281, 210, 14)],
  // A card read without any label row: nothing to place the name by.
  noLabels: [line("雅颂居T7刘工", 1281, 153)],
  // The name on one line (雅颂居T7刘工), and a card of somebody else.
  single: [line("雅颂居T7刘工", 1281, 153), line("微信号：lkl3702070643", 1281, 216, 16)],
  // The nickname line right below the name, its colon not read.
  nickname: [line("雅颂居T7刘工", 1281, 153), line("昵称芳成", 1281, 176, 16), line("微信号：wxid_abc123", 1281, 198, 16)],
  // Two lines far apart are not one name.
  apart: [line("长沙骏晴t8杨高见", 1281, 153), line("微信号：abc", 1281, 216, 16), line("15116497065", 1281, 300)],
  // Review 2026-12-03, each a card of another person: a name plus one character on its own line, a name going on after
  // a colon.
  plusOne: [line("长沙骏晴t8杨高见", 1281, 153), line("5", 1281, 180), line("昵称：若", 1281, 212, 16), line("微信号：wxid_abc123", 1281, 234, 16)],
  colon: [line("雅颂居T7刘工", 1281, 153), line(":销售部", 1281, 180), line("昵称：芳成", 1281, 212, 16), line("微信号：wxid_abc123", 1281, 234, 16)],
  // Fifth review, cards of other people: a wrapped name's next line that looks like a label (号:王五, 号.1), and a chat
  // preview left of the card that looks like one (王小区:好的).
  // The nickname value wraps and is indented. Its continuation sits directly above the WeChat ID row.
  nickWrapped: [line("xiaoxi-acti..", 1128, 71, 10), line("甲乙丙文", 1020, 121, 16), line("昵称:示例联系人12345", 1020, 148, 13), line("678901", 1056, 165, 10), line("微信号:L12345678901", 1020, 181, 12), line("甲乙丙", 1020, 262, 14)],
  labelCut: [line("阳光花园3", 1281, 153), line("号:王五", 1281, 180), line("昵称：五", 1281, 212, 16), line("微信号：wxid_abc123", 1281, 234, 16)],
  labelCutPlus: [line("张三X", 1281, 153), line("号.1", 1281, 180), line("昵称：李", 1281, 212, 16), line("微信号：wxid_abc123", 1281, 234, 16)],
  chatColumn: [line("张三", 1097, 150), line("王小区:好的", 1097, 172, 15), line("李四", 1281, 160), line("昵称：李四", 1282, 215, 16), line("微信号：wxid_abc123", 1281, 236, 16)],
  // Second review: a name starting with a word that is a label elsewhere (朋友圈), and a 昵称 value read apart from its
  // label on the card of 李四.
  labelWord: [line("朋友圈达人小王", 1281, 153), line("15116497065", 1281, 180), line("昵称：小王", 1281, 212, 16), line("微信号：wxid_abc123", 1281, 234, 16)],
  nickApart: [line("李四", 1281, 153), line("昵称：", 1281, 180, 16), line("张三", 1326, 180, 16)],
  // Fourth review: the label misread (呢称), and another label (个性签名) lower down with nothing above the value.
  nickMisread: [line("李四", 1281, 153), line("呢称：", 1281, 180, 16), line("张三", 1326, 180, 16)],
  signApart: [line("李四", 1281, 153), line("微信号：abc", 1281, 180, 16), line("个性签名", 1281, 260, 16), line("张三", 1400, 260, 16)],
  // A line under the 微信号 one row further down (a region value read without its label) is not its end.
  farTail: [line("张三", 1281, 153), line("微信号：abc", 1281, 216, 16), line("22", 1341, 252, 16)],
  // Avatar "0" (H=74, L=1185) beside wrapped name (L=1280, T=153, H=21) must not swallow the first name line.
  avatarZero: [
    "@{ text = '0'; left = 1185; top = 148; bottom = 222; right = 1262 }",
    "@{ text = '龙田数码科技陈'; left = 1280; top = 153; bottom = 174; right = 1427 }",
    "@{ text = '总T17D'; left = 1281; top = 181; bottom = 199; right = 1356 }",
    line("昵称:julia", 1281, 214, 17), line("微信号:julia-0528", 1281, 235, 17),
  ],
  // 盛美半导体马跃采购DW700BS + 9x10px wrapped gender icon "0" (pid=4500, 1.4.28 field frame).
  wrappedGenderIcon: [
    "@{ text = '盛美半导体马跃'; left = 1281; top = 153; bottom = 173; right = 1427 }",
    "@{ text = '采购DW700BS'; left = 1281; top = 181; bottom = 201; right = 1421 }",
    "@{ text = '0'; left = 1286; top = 210; bottom = 220; right = 1295 }",
    line("昵称:跃0", 1281, 239, 18), line("微信号:mayuel76782", 1281, 262, 17),
  ],
};
const script = [
  take("Fold"), take("Convert-FlagEmojis"), take("Core"), take("Like"), take("Test-ReadbackTitle"), take("Get-DeleteReadbackKind"), VISUAL_DELETE_SCRIPT.match(/\$script:cardLabel = [^\r\n]*/u)[0], "$script:labelSet = @()",
  take("Find-CardLabels"), take("Test-IsLabel"), take("Test-Under"), take("Test-Follows"), take("Test-NameOnCard"),
  take("Get-IdTail"), take("Get-IdShape"), take("Add-IdTail"), take("Get-CardIdBandRect"), take("Read-CardIdTail"), take("Select-CardWechatId"), take("Find-WrappedConfirmQuestion"), take("Read-Confirm"), take("Find-Confirm"),
  FAILURE_EVIDENCE_SCRIPT,
  take("Save-DeleteFrame").replace("[System.Windows.Forms.SystemInformation]::VirtualScreen", "[Drawing.Rectangle]::new(0, 0, 160, 120)"),
  String.raw`
  function Get-Popups { 22 }
  function Wait-For($probe, $ms) { & $probe }
  function Forced($stage) { $false }
  function Ask-Eyes { throw "A detected wrapped popup cannot use AI to bypass strict confirmation" }
  function Uncover($h) {}
  function Rect($h) {
    if ($script:confirmFrameTest -and $h -eq $mainHwnd) { return @{ Left = 0; Top = 0; Right = 160; Bottom = 120 } }
    @{ Left = 0; Top = 0; Right = 100; Bottom = 100 }
  }
  function Read-Lines($left,$top,$width,$height,$scale) {
    if ($scale -eq 2) { return $script:secondReadLines }
    $script:confirmLines
  }
  function Read-ConfirmLineText($line,$rect) { $script:shortRead }
  $mainHwnd = 11
  $phase = 'prepare'
  $coreName = Core '嫔@^_^'
  $script:trackSymbolConfirm = $true
  $script:beforeConfirm = @()
  $script:confirmLines = @(
    @{ text = '删除"@^_^"?'; top = 5; bottom = 25 },
    @{ text = '取消'; top = 30 }, @{ text = '删除'; top = 30 }
  )
  $unreadDialog = Read-Confirm
  $unreadWindow = $script:symbolConfirmWindow
  $script:symbolConfirmWindow = $null
  $script:beforeConfirm = @(22)
  $oldDialog = Read-Confirm
  $oldWindow = $script:symbolConfirmWindow
  $script:beforeConfirm = @()
  $script:confirmLines[0].text = '删除"嫔@^_^"?'
  $matchedDialog = Read-Confirm
  $name = 'O®'; $coreName = Core $name
  $script:confirmLines[0].text = '删除°C@"?'
  $script:shortRead = @{ text = '删除"O?"?'; score = 0.9 }
  $script:exactConfirmId = $true
  $shortPopup = Read-Confirm
  $script:shortRead.score = 0.5
  $weakShortRead = Read-Confirm
  $script:shortRead = @{ text = '删除"0?"?'; score = 0.95 }
  $differentShortName = Read-Confirm
  $script:shortRead.text = '删除"O?"?'
  $name = '0®'; $coreName = Core $name
  $script:confirmLines = @($script:confirmLines[0], @{ text = '0'; top = 27; bottom = 29 }) + $script:confirmLines[1..2]
  $characterInAvatar = Read-Confirm
  $name = 'C®'; $coreName = Core $name
  $misreadTitle = Read-Confirm
  $name = 'O®'; $coreName = Core $name
  $script:exactConfirmId = $false
  $shortWithoutId = Read-Confirm
  $script:beforeConfirm = @(22); $script:exactConfirmId = $true
  $oldShortPopup = Read-Confirm
  $phase = 'commit'; $env:XIAOXI_VDEL_SHORT_LINE_CONFIRM = '1'; $env:XIAOXI_VDEL_CONFIRM_HWND = '22'
  $sameShortCommit = Read-Confirm
  $env:XIAOXI_VDEL_CONFIRM_HWND = '23'
  $wrongShortCommit = Read-Confirm
  $env:XIAOXI_VDEL_CONFIRM_HWND = ''; $env:XIAOXI_VDEL_SHORT_LINE_CONFIRM = '0'
  $phase = 'prepare'; $script:beforeConfirm = @()
  $script:exactConfirmId = $false
  $name = '客户长备注有限公司。12345678901'
  $coreName = Core $name
  $script:trackSymbolConfirm = $false
  $script:confirmLines = @()
  $script:secondReadLines = @(
    @{ text = '删除"客户长备注有限公司。'; left = 35; right = 91; top = 5; bottom = 23 },
    @{ text = '前景外文字'; left = 2; right = 22; top = 20; bottom = 35 },
    @{ text = '12345678901"?'; left = 40; right = 86; top = 32; bottom = 50 },
    @{ text = '删除'; top = 80 }
  )
  $noExactId = Read-Confirm
  $script:exactConfirmId = $true
  $wrappedDialog = Read-Confirm
  $script:confirmLines = $script:secondReadLines
  $wrappedPrimary = Read-Confirm
  $script:exactConfirmId = $false
  $primaryWithoutId = Find-Confirm 0
  $script:exactConfirmId = $true
  $script:confirmLines = @()
  $script:secondReadLines[2].text = '123456789010"?'
  $otherContact = Read-Confirm
  $script:confirmLines = @($script:secondReadLines[0], $script:secondReadLines[2], $script:secondReadLines[3])
  $primaryOtherContact = Find-Confirm 0
  $script:confirmLines[2].text = '取消删除'
  $combinedButtons = Find-Confirm 0
  $script:confirmLines[2].text = '删除'
  $script:secondReadLines[2].text = '12345678901"?'
  $script:secondReadLines[0].text = '删除"客户长备注有限公司！'
  $primaryOtherPunctuation = Read-Confirm
  $script:confirmLines = @()
  $otherPunctuation = Read-Confirm
  $script:secondReadLines[0].text = '删除"客户长备注有限公司。'
  $script:secondReadLines[1].left = 42; $script:secondReadLines[1].right = 68
  $interveningInSameColumn = Read-Confirm
  $script:secondReadLines[1].left = 2; $script:secondReadLines[1].right = 22
  $script:beforeConfirm = @(22)
  $script:confirmLines = $script:secondReadLines
  $oldWrappedPopup = Find-Confirm 0
  $phase = 'commit'
  $env:XIAOXI_VDEL_WRAPPED_CONFIRM = '1'
  $env:XIAOXI_VDEL_CONFIRM_HWND = '22'
  $sameCommit = Read-Confirm
  $env:XIAOXI_VDEL_CONFIRM_SCALE = '3'
  $script:confirmLines = $script:secondReadLines
  $primaryCommit = Read-Confirm
  $env:XIAOXI_VDEL_CONFIRM_HWND = '23'
  $wrongCommit = Read-Confirm
  $phase = 'prepare'; $script:beforeConfirm = @()
  $name = '客户-长备注有限公司。12345678901'; $coreName = Core $name
  $script:shortRead = @{ text = '删除"客户-长备注有限公司。'; score = 0.95 }
  $dashRecheck = Read-Confirm
  $script:shortRead.score = 0.6
  $weakDashRecheck = Read-Confirm
  $script:shortRead = @{ text = '删除"客户_长备注有限公司。'; score = 0.95 }
  $wrongDashRecheck = Read-Confirm
  $band = @{ Left = 20; Top = 34; Bottom = 86; Right = 350; TitleStartRight = 84; TitleBottom = 74 }
  $newTitle = @(@{text='其他会话'; left=30; top=45; bottom=65})
  $script:shortRead = @{ text = '其他会话'; score = 0.95 }
  $agreedReadback = Get-DeleteReadbackKind $newTitle '客户长备注' $band
  $notTitle = Get-DeleteReadbackKind @(@{text='其他会话'; left=180; top=45; bottom=65}) '客户长备注' $band
  $bodyText = Get-DeleteReadbackKind @(@{text='其他会话'; left=30; top=75; bottom=84}) '客户长备注' $band
  $script:shortRead.text = '客户长备注'
  $recoveredReadback = Get-DeleteReadbackKind $newTitle '客户长备注' $band
  $script:shortRead = $null
  $unconfirmedReadback = Get-DeleteReadbackKind $newTitle '客户长备注' $band
  # Regression 1: 5b208cf5 wrapped CJK misread without '-': PP-OCRv4 rescue works on exact ID + score >= 0.8 + exact name.
  $phase = 'prepare'; $script:beforeConfirm = @(); $script:trackSymbolConfirm = $false
  $name = '清洁设备销售18610579116'; $coreName = Core $name
  $script:confirmLines = @(
    @{ text = '删除"氵青洁设备销售'; left = 1246; top = 320; right = 1415; bottom = 341 },
    @{ text = '18610579116"?'; left = 1254; top = 350; right = 1399; bottom = 366 },
    @{ text = '删除'; left = 1238; top = 568; right = 1274; bottom = 585 }
  )
  $script:secondReadLines = $script:confirmLines
  $script:lastConfirmReplay = $null
  $script:exactConfirmId = $false
  $script:shortRead = @{ text = '删除"清洁设备销售'; score = 0.96 }
  $wrappedMisreadNoId = Read-Confirm
  $wrappedReplayCaptured = ($null -ne $script:lastConfirmReplay -and $script:lastConfirmReplay.fn -eq 'Read-Confirm' -and $script:lastConfirmReplay.ocr_line_count -gt 0)
  # Use a blank bitmap and the real recorder, with no access to the desktop.
  Add-Type -AssemblyName System.Drawing
  Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition 'public static class XiaoxiScreenPixels { public static bool Copy(System.Drawing.Bitmap bitmap, int x, int y) { return true; } }'
  $env:XIAOXI_FLIGHT_DIR = $env:XIAOXI_CONFIRM_TEST_DIR
  $script:confirmFrameTest = $true
  $script:lastRead = @{ lines = @($name) }
  Save-DeleteFrame 'confirm_unread' ($script:lastConfirmReplay + @{ confirm_observation = 'long_confirmation_unread' }) -Lossless -CaptureWindow 22
  $confirmFrame = $script:deleteFrame
  $script:confirmFrameTest = $false
  $env:XIAOXI_FLIGHT_DIR = ''
  $script:exactConfirmId = $true
  $wrappedMisreadOk = Read-Confirm
  $script:shortRead = @{ text = '删除"清洁设备销售'; score = 0.6 }
  $wrappedMisreadWeak = Read-Confirm
  $script:shortRead = @{ text = '删除"其他设备销售'; score = 0.96 }
  $wrappedMisreadWrong = Read-Confirm
  # Regression 2: b3d9553e raw spaced + fullwidth OCR ('删 除 ℃@" ？', '删 除') and spaced wrapped lines.
  $name = 'O®'; $coreName = Core $name
  $script:trackSymbolConfirm = $true
  $script:confirmLines = @(
    @{ text = '免 扌 ]'; left = 1130; top = 240; right = 1185; bottom = 256 },
    @{ text = '删 除 ℃@" ？'; left = 1160; top = 280; right = 1340; bottom = 300 },
    @{ text = '0'; left = 1160; top = 320; right = 1175; bottom = 335 },
    @{ text = '0 清 空 聊 天 记 录'; left = 1160; top = 360; right = 1320; bottom = 378 },
    @{ text = '删 除'; left = 1240; top = 430; right = 1285; bottom = 448 }
  )
  $script:shortRead = @{ text = '删除"O®"?'; score = 0.96 }
  $spacedShortOk = Read-Confirm
  $script:shortRead = @{ text = '删除"X®"?'; score = 0.96 }
  $spacedShortWrong = Read-Confirm
  $name = '清洁设备销售18610579116'; $coreName = Core $name
  $script:trackSymbolConfirm = $false
  $script:shortRead = $null
  $script:confirmLines = @(
    @{ text = '删 除 "清 洁 设 备 销 售'; left = 1246; top = 320; right = 1415; bottom = 341 },
    @{ text = '18610579116" ？'; left = 1254; top = 350; right = 1399; bottom = 366 },
    @{ text = '删 除'; left = 1238; top = 568; right = 1274; bottom = 585 }
  )
  $spacedWrappedOk = Read-Confirm
  `,
  ...Object.entries(cases).map(([key, lines]) => `$${key} = @(${lines.join(", ")})`),
  `$out = [ordered]@{
    confirmFrame = [string]$confirmFrame
    confirmProof = @([bool]$unreadDialog, [int]$unreadWindow, [bool]$oldDialog, [int]$oldWindow, [bool]$matchedDialog.button)
    shortReplay = @($shortPopup.by, [bool]$shortPopup.button, [bool]$weakShortRead, [bool]$differentShortName, [bool]$shortWithoutId, [bool]$oldShortPopup, [bool]$sameShortCommit.button, [bool]$wrongShortCommit)
    characterInAvatar = [bool]$characterInAvatar
    misreadTitle = [bool]$misreadTitle
    interveningInSameColumn = [bool]$interveningInSameColumn
    primaryWrappedMismatch = @([bool]$primaryWithoutId, [bool]$primaryOtherContact, [bool]$combinedButtons, [bool]$primaryOtherPunctuation)
    wrappedDash = @($dashRecheck.by, [bool]$dashRecheck.button, [bool]$weakDashRecheck, [bool]$wrongDashRecheck)
    readback = @(
      (Get-DeleteReadbackKind @() '客户长备注'),
      (Get-DeleteReadbackKind @(@{text='O®'}) 'O'),
      (Get-DeleteReadbackKind @(@{text='客户长备注'; left=30; top=45; bottom=65}) '客户长备注' $band),
      $agreedReadback, $recoveredReadback, $unconfirmedReadback, $notTitle, $bodyText
    )
    wrappedConfirmProof = @([bool]$noExactId, $wrappedDialog.by, [bool]$wrappedDialog.button, $wrappedPrimary.by, $wrappedPrimary.scale, [bool]$otherContact, [bool]$otherPunctuation, [bool]$oldWrappedPopup, [bool]$sameCommit.button, [bool]$primaryCommit.button, [bool]$wrongCommit)
    wrappedNonDashCjk = @($wrappedMisreadOk.by, [bool]$wrappedMisreadOk.button, [bool]$wrappedMisreadWeak, [bool]$wrappedMisreadWrong, [bool]$wrappedMisreadNoId, [bool]$wrappedReplayCaptured)
    spacedConfirmOcr = @($spacedShortOk.by, [bool]$spacedShortOk.button, [bool]$spacedShortWrong, $spacedWrappedOk.by, [bool]$spacedWrappedOk.button)
    idBand045 = & {
      $b = Get-CardIdBandRect @{ left = 1276; top = 187; right = 1493; bottom = 204 } @{ Left = 1121; Top = 89; Right = 1531; Bottom = 765 }
      @($b.Left, $b.Top, $b.Right, $b.Bottom)
    }
    idBand2ef = & {
      $b = Get-CardIdBandRect @{ left = 1276; top = 187; right = 1497; bottom = 201 } @{ Left = 1121; Top = 89; Right = 1531; Bottom = 765 }
      @($b.Left, $b.Top, $b.Right, $b.Bottom)
    }
    selectCardId = @(
      (& { $wechatId = 'MO18666632971'; $idTail = ''; Select-CardWechatId 'M018666632971' 'MO18666632971' $wechatId }),
      (& { $wechatId = 'MO18666632971'; $idTail = ''; Select-CardWechatId 'M018666632971' 'MO1866663297' $wechatId }),
      (& { $wechatId = 'ldq13823239811'; $idTail = ''; Select-CardWechatId '|dq13823239811' 'Idq13823239811' $wechatId }),
      (& { $wechatId = 'ldq13823239811'; $idTail = ''; Select-CardWechatId 'M018666632971' 'MO18666632971' $wechatId })
    )
    cardIdTail = & {
      $script:lineOcrBudget = [Diagnostics.Stopwatch]::new()
      function Read-SearchLineOcr { $script:tailReads++; $script:tailReading }
      $idLine = @{ left = 1276; top = 187; right = 1475; bottom = 204 }; $card = @{ Left = 1121; Top = 89; Right = 1531; Bottom = 765 }
      $script:tailReads = 0
      $script:tailReading = @{ text = 'i'; score = 0.9 }
      Read-CardIdTail 'testaccountkeq' 'testaccountkeqi' $idLine $card
      Read-CardIdTail 'testaccountkeq' 'testaccountkeqa' $idLine $card
      $script:tailReading = @{ text = 'i'; score = 0.6 }
      Read-CardIdTail 'testaccountkeq' 'testaccountkeqi' $idLine $card
      $script:tailReading = @{ text = '地区：上海'; score = 1.0 }
      Read-CardIdTail 'testaccountkeq' 'testaccountkeqi' $idLine $card
      $before = $script:tailReads
      $script:tailReading = @{ text = 'i'; score = 0.9 }
      Read-CardIdTail 'otheraccountke' 'testaccountkeqi' $idLine $card
      Read-CardIdTail 'testaccountkeqi' 'testaccountkeqi' $idLine $card
      $script:tailReads - $before
    }
    nameFallbackCore = @(((Core '李代强….') -ceq (Core '李代强')), ((Core '李代强2….') -ceq (Core '李代强')))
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
    secondHalf = Test-NameOnCard $wrapped (Core '15116497065')
    plusOne = Test-NameOnCard $plusOne (Core '长沙骏晴t8杨高见')
    colon = Test-NameOnCard $colon (Core '雅颂居T7刘工')
    tailCompletes = & { $wechatId = 'wxid_h09coiiaj8gw22'; $idTail = '22'; Add-IdTail 'wxid_h09coiiaj8gw' }
    tailIgnored = & { $wechatId = 'lk13702070643'; $idTail = 'Andorra'; Add-IdTail 'lkl3702070643' }
    tailNotExact = & { $wechatId = 'wxid_h09coiiaj8gw22x'; $idTail = '22'; Add-IdTail 'wxid_h09coiiaj8gw' }
    labelWordWhole = Test-NameOnCard $labelWord (Core '朋友圈达人小王15116497065')
    labelWordHalf = Test-NameOnCard $labelWord (Core '15116497065')
    nickApart = Test-NameOnCard $nickApart (Core '张三')
    nickWrapped = Test-NameOnCard $nickWrapped (Core '甲乙丙')
    labelCut = Test-NameOnCard $labelCut (Core '阳光花园3')
    labelCutPlus = Test-NameOnCard $labelCutPlus (Core '张三')
    chatColumn = Test-NameOnCard $chatColumn (Core '张三')
    fieldWrapped = Test-NameOnCard $fieldWrapped (Core '长沙骏晴t8杨高见15116497065')
    fieldMisread = Test-NameOnCard $fieldMisread (Core '雅颂居T7刘工')
    noLabels = Test-NameOnCard $noLabels (Core '雅颂居T7刘工')
    nickMisread = Test-NameOnCard $nickMisread (Core '张三')
    signApart = Test-NameOnCard $signApart (Core '张三')
    farTail = Get-IdTail $farTail ($farTail | Where-Object { $_.text -like '微信号*' })
    avatarZeroOk = Test-NameOnCard $avatarZero (Core '龙田数码科技陈总T17D')
    avatarZeroWrong = Test-NameOnCard $avatarZero (Core '龙田数码科技王总T17D')
    wrappedGenderIconOk = Test-NameOnCard $wrappedGenderIcon (Core '盛美半导体马跃采购DW700BS')
    wrappedGenderIconWrong = Test-NameOnCard $wrappedGenderIcon (Core '盛美半导体王跃采购DW700BS')
    vvShape = (Get-IdShape 'vvman555') -eq (Get-IdShape 'wman555')
    flagWrappedOk = & {
      $phase = 'prepare'; $script:beforeConfirm = @(); $script:trackSymbolConfirm = $false
      $script:exactConfirmId = $true; $uniqueName = $false; $wechatId = 'chao848988404'; $nameShown = $true
      $name = '淡定.低调.大白\u{1F1E8}\u{1F1F3} PLAAE0086'; $coreName = Core $name
      $script:confirmLines = @(
        @{ text = '删除"淡定.低调.大白CN'; left = 1246; top = 280; right = 1430; bottom = 301 },
        @{ text = 'PLAAE0086"?'; left = 1260; top = 310; right = 1410; bottom = 328 },
        @{ text = '删除'; left = 1238; top = 568; right = 1274; bottom = 585 }
      )
      $script:secondReadLines = $script:confirmLines
      $okRes = Read-Confirm
      $name = '淡定.低调.大白\u{1F1FA}\u{1F1F8} PLAAE0086'; $coreName = Core $name
      $wrongFlagRes = Read-Confirm
      @([bool]$okRes.button, [string]$okRes.by, [bool]$wrongFlagRes)
    }
    uniqueNoIdWrapped = & {
      $phase = 'prepare'; $script:beforeConfirm = @(); $script:trackSymbolConfirm = $false
      $script:exactConfirmId = $false
      $name = '龙田数码科技 陈总 T17D'; $coreName = Core $name
      $script:confirmLines = @(
        @{ text = '删除"龙田数码科技 陈总'; left = 1246; top = 280; right = 1430; bottom = 301 },
        @{ text = 'T17D"?'; left = 1260; top = 310; right = 1390; bottom = 328 },
        @{ text = '删除'; left = 1238; top = 568; right = 1274; bottom = 585 }
      )
      $script:secondReadLines = $script:confirmLines
      $uniqueName = $true; $wechatId = ''; $nameShown = $true
      $okNoId = Read-Confirm
      $wechatId = 'julia-0528'
      $blockedHasId = Read-Confirm
      $wechatId = ''; $uniqueName = $false
      $blockedNotUnique = Read-Confirm
      @([bool]$okNoId.button, [string]$okNoId.by, [bool]$blockedHasId, [bool]$blockedNotUnique)
    }
  }
  $out | ConvertTo-Json -Compress`
].join("\n");
const confirmTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "card-check-"));
let out;
try {
  const file = path.join(confirmTestDir, "case.ps1");
  fs.writeFileSync(file, "\ufeff" + script, "utf8");
  const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], {
    encoding: "utf8", env: { ...process.env, XIAOXI_CONFIRM_TEST_DIR: confirmTestDir },
  });
  assert.equal(run.status, 0, run.stderr);
  out = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
  assert.match(out.confirmFrame, /-cleanup\.confirm_unread\.png$/u);
  const png = fs.readFileSync(path.join(confirmTestDir, out.confirmFrame));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const meta = JSON.parse(fs.readFileSync(path.join(confirmTestDir, out.confirmFrame.replace(/\.png$/u, ".json")), "utf8"));
  assert.equal(meta.image, out.confirmFrame);
  assert.equal(meta.lossless, true);
  assert.deepEqual([meta.width, meta.height], [100, 100], "the lossless frame is limited to the confirmation popup");
  assert.equal(meta.note.phase, "prepare");
  assert.equal(meta.note.confirm_observation, "long_confirmation_unread");
  assert.equal(meta.note.ocr_line_count, 3);
  assert.deepEqual(Object.keys(meta.note).sort(), [
    "at", "confirm_observation", "exactConfirmId", "fn", "ocr_line_count", "phase", "popups", "rect", "result", "trackSymbolConfirm",
  ], "the note records structural evidence without names or OCR text");
} finally {
  fs.rmSync(confirmTestDir, { recursive: true, force: true });
}
assert.deepEqual(out.confirmProof, [false, 22, false, 0, true], "the fresh unread dialog is evidence without authorizing a click");
assert.deepEqual(out.shortReplay, ["short_line_ocr", true, false, false, false, false, true, false],
  "short-name recovery requires a confident exact letter, verified ID and the same fresh popup");
assert.equal(out.characterInAvatar, false, "text under the avatar cannot identify the subject of the delete question");
assert.equal(out.misreadTitle, false, "a malformed quote cannot confirm the OCR's substituted letter");
assert.equal(out.interveningInSameColumn, false, "another line inside the question column cannot be skipped");
assert.deepEqual(out.primaryWrappedMismatch, [false, false, false, false], "a wrapped title cannot bypass ID or exact-name checks through a generic confirmation");
assert.deepEqual(out.wrappedDash, ["wrapped_ocr", true, false, false], "the wrapped title must read the actual dash at sufficient confidence");
assert.deepEqual(out.readback, ["title_unreadable", "short_title_unverifiable", "same_title_visible", "title_changed", "same_title_visible", "title_unverified", "title_unreadable", "title_unreadable"],
  "an unreadable or ambiguous title cannot be counted as a confirmed deletion");
assert.deepEqual(out.wrappedConfirmProof, [false, "wrapped_ocr", true, "wrapped_ocr", 3, false, false, false, true, true, false],
  "wrapped read requires exact profile ID, the whole quoted name and the same fresh window at commit");
assert.deepEqual(out.wrappedNonDashCjk, ["wrapped_ocr", true, false, false, false, true],
  "wrapped non-dash CJK misread recovers only with exact ID, confident exact name, and records replay on miss");
assert.deepEqual(out.spacedConfirmOcr, ["short_line_ocr", true, false, "wrapped_ocr", true],
  "spaced and fullwidth Windows OCR lines normalize via Fold for short-line and wrapped confirms");
assert.ok(out.idBand045[2] <= 1494 && out.idBand2ef[2] <= 1494,
  "Get-CardIdBandRect clamps ID crop strictly inside WeChat white card excluding right shadow border: " + JSON.stringify([out.idBand045, out.idBand2ef]));
assert.deepEqual(out.selectCardId, ["MO18666632971", "M018666632971", "Idq13823239811", "MO18666632971"],
  "Select-CardWechatId upgrades exact matches, preserves valid same_shape over truncated line reads, and never matches wrong contacts");
assert.deepEqual(out.cardIdTail, ["i", "", "", "", "", "", 0],
  "one wrapped character is taken only when it is read clearly and completes exactly the stored 微信号");
assert.match(VISUAL_DELETE_SCRIPT, /\$lineReading = Read-SearchLineOcrScaled \$bandBitmap/u, "the card's 微信号 is read at twice its size");
assert.deepEqual(out.nameFallbackCore, [true, false],
  "card single-line name fallback strips trailing ellipsis dots while rejecting different names");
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
assert.equal(out.secondHalf, false, "the second line of another person's wrapped name is not a name of its own");
assert.equal(out.plusOne, false, "a name plus a character on the next line is another person");
assert.equal(out.colon, false, "a name going on after a colon is another person");
assert.equal(out.tailCompletes, "wxid_h09coiiaj8gw22", "a tail completing the stored 微信号 is joined");
assert.equal(out.tailIgnored, "lkl3702070643", "a line below that does not complete it changes nothing");
assert.equal(out.tailNotExact, "wxid_h09coiiaj8gw", "a tail that does not make exactly the stored 微信号 is not joined");
assert.equal(out.labelWordWhole, true, "a name starting with 朋友圈 is still one name");
assert.equal(out.labelWordHalf, false, "its second line is not a name of its own");
assert.equal(out.nickApart, false, "a 昵称 value elsewhere on the card is not the name");
assert.equal(out.nickWrapped, true, "a wrapped 昵称 value between the name and the 微信号 row is a label");
assert.equal(out.labelCut, false, "a wrapped name's next line looking like a label does not cut the name");
assert.equal(out.labelCutPlus, false, "nor lets its first line pass with one more character");
assert.equal(out.chatColumn, false, "a chat preview looking like a label does not move the card's column");
assert.equal(out.fieldWrapped, true, "浩阳's card: the chat list left of the name does not hide it");
assert.equal(out.fieldMisread, true, "浩阳's card: 昵称 read as 坭称 is a label, not the name's second line");
assert.equal(out.noLabels, false, "a card read without a label row shows no name");
assert.equal(out.nickMisread, false, "nor when OCR misreads the label");
assert.equal(out.signApart, false, "nor a value of another label lower down");
// At commit the vision model is asked only about the confirm prepare checked.
assert.match(VISUAL_DELETE_SCRIPT, /if \(\$phase -eq "commit" -and \[string\]\$h -ne \[string\]\$env:XIAOXI_VDEL_CONFIRM_HWND\) \{ return \$dialog \}\r?\n  Uncover \$h/u);
assert.equal(out.farTail, "", "a line a row further down is not the 微信号's end");
assert.equal(out.avatarZeroOk, true, "avatar '0' box beside the wrapped name does not swallow the first name line");
assert.equal(out.avatarZeroWrong, false, "avatar '0' fix never accepts a different name");
assert.equal(out.wrappedGenderIconOk, true, "tiny wrapped gender icon '0' at end of multi-line name is ignored");
assert.equal(out.wrappedGenderIconWrong, false, "tiny wrapped gender icon rule never accepts a different name");
assert.match(VISUAL_DELETE_SCRIPT, /\$nameRows = @\(\$aboveInCol \| Where-Object \{ \(\$_.bottom - \$_.top\) -gt \$maxH \* 0\.65/u, "multi-line PP-OCRv4 card name rescue branch is present");
assert.equal(out.vvShape, true, "Get-IdShape normalizes vv to w for OCR");
assert.deepEqual(out.flagWrappedOk, [true, "wrapped_ocr", false], "Convert-FlagEmojis matches CN flag emoji in wrapped confirm while rejecting wrong country flags");
assert.deepEqual(out.uniqueNoIdWrapped, [true, "wrapped_ocr", false, false], "wrapped confirm accepts uniqueName+noStoredId+nameShown but still rejects unverified stored ID or non-unique names");
// The shape alone never decides: it counts only beside the name on the card.
// Never where the 微信号 alone must decide (REQUIRE_ID: the title not confirmed, or a row from a near 微信号).
// ... and only when the 微信号 search itself opened the chat (second review: by name, friends of one name differ by it).
assert.match(VISUAL_DELETE_SCRIPT, /\$idCheck\.same_shape = \[bool\]\(\$openedById -and -not \$requireId -and \$wechatId -and \$shownId -and \$nameShown -and/u);
assert.match(require("node:fs").readFileSync(require("node:path").join(__dirname, "wechat_delete_contact.cjs"), "utf8"), /XIAOXI_DELETE_OPENED_BY_ID: openedType === "wechat_id" \? "1" : "0"/u);
// A name of symbols with no letter left is never confirmed; its confirm is a window the 删除联系人 press opened.
assert.match(VISUAL_DELETE_SCRIPT, /if \(\$coreName\.Length -eq 0\) \{ return \$null \}/u);
// ... and the vision model is never asked about the confirm of a name of symbols.
assert.match(VISUAL_DELETE_SCRIPT, /if \(\$coreName\.Length -lt 2\) \{ return \$dialog \}\r?\n  \$h = if \(\$dialog\)/u);
assert.match(VISUAL_DELETE_SCRIPT, /\$script:beforeConfirm = @\(Get-Popups\)\r?\nPress \$item\.x \$item\.y "confirm"/u);
// At commit a name of symbols is pressed only on the confirm prepare checked, and the letter it keeps is in the question.
assert.match(VISUAL_DELETE_SCRIPT, /if \(\$short -and \$phase -eq "commit" -and \[string\]\$h -ne \[string\]\$env:XIAOXI_VDEL_CONFIRM_HWND\) \{ continue \}/u);
assert.match(VISUAL_DELETE_SCRIPT, /confirm_hwnd = \[string\]\$dialog\.hwnd/u);
// A name of symbols takes the confirm only from a window this run opened, after the card's 微信号 matched.
assert.match(VISUAL_DELETE_SCRIPT, /if \(\$short -and \$h -eq \$mainHwnd\) \{ continue \}/u);
assert.match(VISUAL_DELETE_SCRIPT, /if \(-not \$nameShown -and \$idCheck\.id_check_state -ne "matched"\) \{ Close-Opened; Out-Result \$false "profile" "chat_title_mismatch"/u);
// A search that opened nobody leaves its popup picture in the flight record, where a capsule collects it.
{
  const { saveSearchFrame } = require("./wechat_delete_contact.cjs");
  const { collectFlight, flightDirectory } = require("../../src/main/flight-recorder.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-frame-"));
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32)]);
  const capture = path.join(os.tmpdir(), `xiaoxi-search-capture-${require("node:crypto").randomBytes(16).toString("hex")}.png`);
  fs.writeFileSync(capture, png, { flag: "wx" });
  const at = new Date();
  const opened = { ok: false, reason: "exact_search_result_not_found", searchQuery: "长沙骏晴t8杨高见15116497065",
    diagnostics: { rule_id: "search-r015", candidate_count: 0, visual_candidate_count: 18, ocr_ok: true, search_capture_file: capture } };
  const frame = saveSearchFrame(opened, "name_fallback", { dir: flightDirectory(root), now: at });
  assert.match(frame, /-cleanup\.search\.png$/u);
  const flight = collectFlight(root, { at: at.getTime() + 1000 });
  assert.deepEqual(flight.steps.map(step => step.step), ["cleanup.search"]);
  assert.deepEqual(flight.steps[0].note, { reason: "exact_search_result_not_found", searchRule: "search-r015", searchCandidates: 0, searchVisualCandidates: 18, searchOcrOk: true, searchQueryType: "name_fallback" });
  assert.equal(flight.steps[0].lossless, true);
  assert.equal(flight.files[0].name.toLowerCase(), frame);
  assert.deepEqual(fs.readFileSync(flight.files[0].file), png);
  assert.equal(fs.existsSync(capture), false, "the temporary capture is consumed");
  assert.ok(!JSON.stringify(flight.steps).includes("长沙"), "the query never goes into the note");
  assert.equal(saveSearchFrame({ ok: false }, "name", { dir: flightDirectory(root) }), "", "no picture, nothing written");
  fs.writeFileSync(capture, png, { flag: "wx" });
  assert.equal(saveSearchFrame(opened, "name", { dir: "" }), "", "off outside the internal profile");
  assert.equal(fs.existsSync(capture), false, "no temporary capture is retained outside the internal profile");
  fs.rmSync(root, { recursive: true, force: true });
}
assert.match(VISUAL_DELETE_SCRIPT, /if \(-not \(Test-DeleteReadbackWindow\) -or -not \$headCopyOk\)\s*\{\s*return @\{ kind = "readback_interrupted" \}\s*\}/u,
  "failed screen capture must never count as chat_cleared");
assert.match(VISUAL_DELETE_SCRIPT, /if \(-not \$script:lastDotsCopyOk\)\s*\{\s*return @\{ kind = "readback_interrupted" \}\s*\}/u,
  "failed dots capture must never count as chat_cleared");
assert.match(VISUAL_DELETE_SCRIPT, /\$vk -eq "title_unreadable" -or \$vk -eq "short_title_unverifiable"\)\s*-and\s*\$head\.Count -eq 0/u,
  "short/symbol names allow chat_cleared verification only when the chat header and dots are completely gone");
console.log("wechat delete card self-check passed: wrapped names and 微信号, the person icon, 1/l shape beside the name, symbol names at the confirm");
