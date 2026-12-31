"use strict";

const { runPowerShellAsync } = require("./wechat_window_driver.cjs");

const FAVORITE_CATEGORIES = ["视频号", "小程序", "公众号", "链接", "笔记", "图片", "文件", "语音", "位置", "聊天记录"];

function normalizeRecipientText(value) {
  return String(value || "")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function recipientMatches(headerRecipient, expectedRecipient) {
  const actualRaw = String(headerRecipient || "").trim();
  const expectedRaw = String(expectedRecipient || "").trim();
  if (!actualRaw || !expectedRaw) return false;
  const actual = normalizeRecipientText(actualRaw);
  const expected = normalizeRecipientText(expectedRaw);
  if (actual === expected) return true;
  // WeChat displays enterprise suffix "@公司名" after the name in some headers.
  const actualBase = normalizeRecipientText(actualRaw.split("@")[0]);
  const expectedBase = normalizeRecipientText(expectedRaw.split("@")[0]);
  return Boolean(actualBase && expectedBase && actualBase === expectedBase);
}

function extractRecipientFromHeader(headerName) {
  const text = String(headerName || "").trim();
  const match = text.match(/发送收藏给\s*["“”']([^"“”']+)["“”']/);
  if (match && match[1]) return match[1].trim();
  const fallback = text.match(/发送收藏给\s*(.+)$/);
  return fallback && fallback[1] ? fallback[1].replace(/^["“”']+|["“”']+$/g, "").trim() : "";
}

function deriveFavoriteQuery(title) {
  const raw = String(title || "")
    .replace(/["“”'‘’（）()\[\]【】]/g, " ")
    .trim();
  if (!raw) return "";
  // WeChat concatenates title + author + date in UIA Name; search using only the first clean phrase.
  const firstPhrase = raw.split(/[！!？?。；;，,、|｜—–·\-]+/)[0].replace(/\s+/g, " ").trim();
  const candidate = firstPhrase.length >= 2 ? firstPhrase : raw.replace(/\s+/g, " ").trim();
  return candidate.slice(0, 14).trim();
}

function parseFavoriteItemName(rawName) {
  const raw = String(rawName || "").replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return null;
  let category = "其他";
  let rest = raw;
  for (const prefix of FAVORITE_CATEGORIES) {
    if (raw.startsWith(prefix)) {
      category = prefix;
      rest = raw.slice(prefix.length).trim();
      break;
    }
  }
  const title = (rest || raw).slice(0, 120).trim();
  return {
    category,
    title,
    rawName: raw.slice(0, 400),
    query: deriveFavoriteQuery(title)
  };
}

function normalizeMatchText(value) {
  return String(value || "").replace(/[\s\u200B-\u200F\u2060\uFEFF]/g, "").toLowerCase();
}

function matchFavoriteItem(items, favorite) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!favorite || typeof favorite !== "object") return { status: "not_found", count: 0 };
  const targetRaw = normalizeMatchText(favorite.rawName);
  const targetTitle = normalizeMatchText(favorite.title);
  const targetCategory = String(favorite.category || "").trim();

  if (targetRaw) {
    const exact = list.filter((item) => normalizeMatchText(item.rawName) === targetRaw);
    if (exact.length === 1) return { status: "matched", item: exact[0], count: 1 };
    if (exact.length > 1) return { status: "ambiguous", count: exact.length };
    const prefixKey = targetRaw.slice(0, 36);
    if (prefixKey.length >= 10) {
      const prefixHits = list.filter((item) => normalizeMatchText(item.rawName).startsWith(prefixKey));
      if (prefixHits.length === 1) return { status: "matched", item: prefixHits[0], count: 1 };
      if (prefixHits.length > 1) return { status: "ambiguous", count: prefixHits.length };
    }
  }

  if (targetTitle) {
    const scoped = targetCategory && targetCategory !== "其他"
      ? list.filter((item) => item.category === targetCategory)
      : list;
    const hits = scoped.filter((item) => {
      const itemTitle = normalizeMatchText(item.title);
      return itemTitle && (itemTitle === targetTitle || itemTitle.includes(targetTitle) || targetTitle.includes(itemTitle));
    });
    if (hits.length === 1) return { status: "matched", item: hits[0], count: 1 };
    if (hits.length > 1) return { status: "ambiguous", count: hits.length };
  }

  return { status: "not_found", count: 0 };
}

function psEscape(str) {
  return `'${String(str || "").replace(/'/g, "''")}'`;
}

function toArray(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

const UIA_HELPERS_PS = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if (-not ([System.Management.Automation.PSTypeName]'XiaoxiFavWin32').Type) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public class XiaoxiFavWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
}

function Click-RectCenter($rect) {
  $x = [int]($rect.X + $rect.Width / 2)
  $y = [int]($rect.Y + $rect.Height / 2)
  [XiaoxiFavWin32]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 60
  [XiaoxiFavWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [XiaoxiFavWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
}

function Send-Escape {
  [XiaoxiFavWin32]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [XiaoxiFavWin32]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero)
}

function Find-WeixinMainWindow {
  $procs = Get-Process -Name Weixin, WeChat -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
  foreach ($p in $procs) {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
    if ($el -and ($el.Current.ClassName -eq 'mmui::MainWindow' -or $el.Current.ClassName -eq 'WeChatMainWndForPC')) {
      return $el
    }
  }
  return $null
}

function Find-FavDialogParts($root) {
  $header = $null
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $lists = @()
  $msgList = $null
  $cancelBtn = $null
  $buttons = @()
  $edits = @()
  for ($i = 0; $i -lt $all.Count; $i++) {
    $el = $all.Item($i)
    $ct = $el.Current.ControlType.ProgrammaticName
    $nm = $el.Current.Name
    $r = $el.Current.BoundingRectangle
    if ($r.Width -le 0 -or $r.Height -le 0) { continue }
    if (-not $header -and $ct -eq 'ControlType.Text' -and $nm -like '发送收藏给*') {
      $header = $el
    } elseif ($ct -eq 'ControlType.List' -and $nm -ne '消息' -and $nm -ne '会话') {
      $lists += $el
    } elseif ($ct -eq 'ControlType.List' -and $nm -eq '消息') {
      $msgList = $el
    } elseif ($ct -eq 'ControlType.Button') {
      $buttons += $el
      if ($nm -eq '取消') { $cancelBtn = $el }
    } elseif ($ct -eq 'ControlType.Edit' -and $nm -eq '搜索') {
      $edits += $el
    }
  }
  $itemsList = $null
  $maxW = 0
  foreach ($l in $lists) {
    $lr = $l.Current.BoundingRectangle
    if ($header) {
      $hr = $header.Current.BoundingRectangle
      # Right-hand favorites/search-results list sits directly below the dialog header.
      if ([Math]::Abs($lr.Y - ($hr.Y + $hr.Height)) -gt 40) { continue }
    }
    if ($lr.Width -gt $maxW) { $maxW = $lr.Width; $itemsList = $l }
  }
  $sendBtn = $null
  if ($cancelBtn) {
    $cr = $cancelBtn.Current.BoundingRectangle
    foreach ($b in $buttons) {
      if ($b.Current.Name -eq '发送') {
        $br = $b.Current.BoundingRectangle
        if ([Math]::Abs($br.Y - $cr.Y) -lt 20 -and $br.X -lt $cr.X) {
          $sendBtn = $b; break
        }
      }
    }
  }
  $searchEdit = $null
  if ($header) {
    $hr = $header.Current.BoundingRectangle
    foreach ($ed in $edits) {
      $er = $ed.Current.BoundingRectangle
      if ($er.X -ge ($hr.X - 260) -and $er.X -lt ($hr.X + $hr.Width) -and $er.Y -ge ($hr.Y - 30) -and $er.Y -le ($hr.Y + 100)) {
        $searchEdit = $ed; break
      }
    }
  }
  $msgCount = 0
  $msgLast = ''
  if ($msgList) {
    $mRows = $msgList.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)))
    $msgCount = $mRows.Count
    if ($msgCount -gt 0) {
      $msgLast = ($mRows.Item($msgCount - 1).Current.Name -replace "\r|\n", " ").Trim()
    }
  }
  return @{
    header = $header
    itemsList = $itemsList
    sendBtn = $sendBtn
    cancelBtn = $cancelBtn
    searchEdit = $searchEdit
    msgCount = $msgCount
    msgLast = $msgLast
  }
}

function Close-FavDialog($parts) {
  if ($parts.cancelBtn) {
    Click-RectCenter $parts.cancelBtn.Current.BoundingRectangle
    Start-Sleep -Milliseconds 180
  } else {
    Send-Escape
    Start-Sleep -Milliseconds 180
  }
}

function Read-FavListItems($itemsList) {
  $out = @()
  if (-not $itemsList) { return $out }
  $lr = $itemsList.Current.BoundingRectangle
  $rows = $itemsList.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)))
  for ($i = 0; $i -lt $rows.Count; $i++) {
    $el = $rows.Item($i)
    $nm = ($el.Current.Name -replace "\r|\n", " ").Trim()
    if ($nm) {
      $r = $el.Current.BoundingRectangle
      $visTop = [Math]::Max($r.Y, $lr.Y)
      $visBottom = [Math]::Min($r.Y + $r.Height, $lr.Y + $lr.Height)
      $visHeight = $visBottom - $visTop
      if ($visHeight -ge 24) {
        $out += [PSCustomObject]@{ name = $nm; x = [int]$r.X; y = [int]$visTop; w = [int]$r.Width; h = [int]$visHeight }
      }
    }
  }
  return $out
}
`;

async function listWechatFavoritesAsync({ signal } = {}) {
  const script = `
${UIA_HELPERS_PS}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Find-WeixinMainWindow
if (-not $root) {
  @{ ok = $false; reason = 'wechat_window_missing'; error = '未检测到已登录的电脑微信窗口，请先打开微信。' } | ConvertTo-Json -Compress
  exit 0
}
$hwnd = [IntPtr]$root.Current.NativeWindowHandle
if ([XiaoxiFavWin32]::IsIconic($hwnd)) { [XiaoxiFavWin32]::ShowWindow($hwnd, 9) | Out-Null; Start-Sleep -Milliseconds 250 }
[XiaoxiFavWin32]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 150

$parts = Find-FavDialogParts $root
$openedHere = $false
if (-not $parts.header) {
  $favBtn = $root.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '发送收藏'))
  )
  if (-not $favBtn) {
    @{ ok = $false; reason = 'wechat_favorite_button_missing'; error = '当前微信窗口未找到「发送收藏」按钮，请先打开任意聊天窗口并确认已使用微信 4.x PC 版。' } | ConvertTo-Json -Compress
    exit 0
  }
  Click-RectCenter $favBtn.Current.BoundingRectangle
  $openedHere = $true
  for ($t = 0; $t -lt 12; $t++) {
    Start-Sleep -Milliseconds 200
    $parts = Find-FavDialogParts $root
    if ($parts.header -and $parts.itemsList) { break }
  }
}
if (-not $parts.header -or -not $parts.itemsList) {
  if ($openedHere) { Send-Escape }
  @{ ok = $false; reason = 'wechat_favorite_dialog_missing'; error = '点击「发送收藏」后未检测到收藏弹窗，请确认微信窗口未被遮挡后重试。' } | ConvertTo-Json -Compress
  exit 0
}
$rawItems = Read-FavListItems $parts.itemsList
if ($openedHere) { Close-FavDialog $parts }
@{ ok = $true; items = @($rawItems | ForEach-Object { $_.name }) } | ConvertTo-Json -Compress -Depth 4
`;
  const payload = await runPowerShellAsync(script, {}, { timeoutMs: 15000, signal });
  if (!payload?.ok) {
    return { ok: false, reason: payload?.reason || "favorite_list_failed", error: payload?.error || "读取微信收藏失败。" };
  }
  const items = toArray(payload.items)
    .map(parseFavoriteItemName)
    .filter(Boolean);
  return { ok: true, items };
}

async function prepareWechatFavoriteDialogAsync({ expectedRecipient, favorite, forceSearch = false, signal } = {}) {
  const query = String(favorite?.query || deriveFavoriteQuery(favorite?.title || "") || "").trim();
  const targetRaw = String(favorite?.rawName || "").trim();
  const targetTitle = String(favorite?.title || "").trim();
  const targetCategory = String(favorite?.category || "").trim();

  const script = `
${UIA_HELPERS_PS}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Find-WeixinMainWindow
if (-not $root) {
  @{ ok = $false; reason = 'wechat_window_missing'; error = '未检测到已登录的电脑微信窗口。' } | ConvertTo-Json -Compress
  exit 0
}
$hwnd = [IntPtr]$root.Current.NativeWindowHandle
if ([XiaoxiFavWin32]::IsIconic($hwnd)) { [XiaoxiFavWin32]::ShowWindow($hwnd, 9) | Out-Null; Start-Sleep -Milliseconds 250 }
[XiaoxiFavWin32]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 150

$parts = Find-FavDialogParts $root
$openedHere = $false
if (-not $parts.header) {
  $favBtn = $root.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, '发送收藏'))
  )
  if (-not $favBtn) {
    @{ ok = $false; reason = 'wechat_favorite_button_missing'; error = '未找到「发送收藏」按钮。' } | ConvertTo-Json -Compress
    exit 0
  }
  Click-RectCenter $favBtn.Current.BoundingRectangle
  $openedHere = $true
  for ($t = 0; $t -lt 15; $t++) {
    Start-Sleep -Milliseconds 200
    $parts = Find-FavDialogParts $root
    if ($parts.header -and $parts.itemsList) { break }
  }
}
if (-not $parts.header -or -not $parts.itemsList) {
  if ($openedHere) { Send-Escape }
  @{ ok = $false; reason = 'wechat_favorite_dialog_missing'; error = '未打开微信「发送收藏」弹窗。' } | ConvertTo-Json -Compress
  exit 0
}
$headerText = $parts.header.Current.Name
$sendEnabledBefore = if ($parts.sendBtn) { [bool]$parts.sendBtn.Current.IsEnabled } else { $false }
$items = Read-FavListItems $parts.itemsList
@{
  ok = $true
  headerText = $headerText
  sendEnabledBefore = $sendEnabledBefore
  hasSearchEdit = [bool]$parts.searchEdit
  searchUsed = $false
  msgCount = $parts.msgCount
  msgLast = $parts.msgLast
  items = $items
} | ConvertTo-Json -Compress -Depth 4
`;
  const data = await runPowerShellAsync(script, {}, { timeoutMs: 15000, signal });
  if (!data?.ok) return { ok: false, sendAttempted: false, reason: data?.reason || "favorite_prepare_failed", error: data?.error || "打开收藏弹窗失败。" };

  const headerRecipient = extractRecipientFromHeader(data.headerText);
  if (expectedRecipient && !recipientMatches(headerRecipient, expectedRecipient)) {
    await cancelWechatFavoriteDialogAsync({ signal }).catch(() => {});
    return {
      ok: false,
      sendAttempted: false,
      reason: "favorite_recipient_mismatch",
      error: `收藏弹窗收件人「${headerRecipient || "未知"}」与目标「${expectedRecipient}」不一致，已取消发送。`
    };
  }

  let parsedItems = toArray(data.items).map((row) => ({ ...parseFavoriteItemName(row.name), rect: row })).filter((x) => x && x.rawName);
  let matched = matchFavoriteItem(parsedItems, { rawName: targetRaw, title: targetTitle, category: targetCategory });

  if ((forceSearch || matched.status === "not_found") && data.hasSearchEdit && query) {
    const searchScript = `
${UIA_HELPERS_PS}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Find-WeixinMainWindow
if (-not $root) { @{ ok = $false; reason = 'wechat_window_missing' } | ConvertTo-Json -Compress; exit 0 }
$parts = Find-FavDialogParts $root
if (-not $parts.header -or -not $parts.searchEdit -or -not $parts.itemsList) {
  @{ ok = $false; reason = 'wechat_favorite_search_missing' } | ConvertTo-Json -Compress; exit 0
}
Click-RectCenter $parts.searchEdit.Current.BoundingRectangle
Start-Sleep -Milliseconds 100
Set-Clipboard -Value ${psEscape(query)}
Start-Sleep -Milliseconds 80
[XiaoxiFavWin32]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
[XiaoxiFavWin32]::keybd_event(0x41, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 30
[XiaoxiFavWin32]::keybd_event(0x41, 0, 2, [UIntPtr]::Zero)
[XiaoxiFavWin32]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 30
[XiaoxiFavWin32]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
[XiaoxiFavWin32]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 700
$parts = Find-FavDialogParts $root
$items = Read-FavListItems $parts.itemsList
@{ ok = $true; items = @($items) } | ConvertTo-Json -Compress -Depth 4
`;
    const sdata = await runPowerShellAsync(searchScript, {}, { timeoutMs: 12000, signal });
    if (sdata?.ok && sdata.items !== undefined) {
      parsedItems = toArray(sdata.items).map((row) => ({ ...parseFavoriteItemName(row.name), rect: row })).filter((x) => x && x.rawName);
      matched = matchFavoriteItem(parsedItems, { rawName: targetRaw, title: targetTitle, category: targetCategory });
    }
  }

  if (matched.status !== "matched") {
    await cancelWechatFavoriteDialogAsync({ signal }).catch(() => {});
    return {
      ok: false,
      sendAttempted: false,
      reason: matched.status === "ambiguous" ? "favorite_item_ambiguous" : "favorite_item_not_found",
      error: matched.status === "ambiguous"
        ? `收藏中匹配到 ${matched.count} 条相近内容，为防止误发已取消，请给该收藏起更独特的标题。`
        : "未在微信收藏中找到所选卡片，已取消发送。"
    };
  }

  const r = matched.item.rect;
  const rx = Math.trunc(Number(r?.x));
  const ry = Math.trunc(Number(r?.y));
  const rw = Math.trunc(Number(r?.w));
  const rh = Math.trunc(Number(r?.h));
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) {
    await cancelWechatFavoriteDialogAsync({ signal }).catch(() => {});
    return { ok: false, sendAttempted: false, reason: "favorite_select_rect_invalid", error: "收藏卡片位置无效，已取消发送。" };
  }
  const selectScript = `
${UIA_HELPERS_PS}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Find-WeixinMainWindow
if (-not $root) { @{ ok = $false; reason = 'wechat_window_missing' } | ConvertTo-Json -Compress; exit 0 }
$hwnd = [IntPtr]$root.Current.NativeWindowHandle
[XiaoxiFavWin32]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Milliseconds 120
$parts = Find-FavDialogParts $root
if (-not $parts.header -or -not $parts.sendBtn) {
  @{ ok = $false; reason = 'wechat_favorite_dialog_closed' } | ConvertTo-Json -Compress; exit 0
}
Click-RectCenter @{ X = ${rx}; Y = ${ry}; Width = ${rw}; Height = ${rh} }
Start-Sleep -Milliseconds 350
$parts = Find-FavDialogParts $root
if (-not $parts.header) {
  @{ ok = $false; reason = 'dialog_closed_on_select' } | ConvertTo-Json -Compress; exit 0
}
$sendEnabledAfter = if ($parts.sendBtn) { [bool]$parts.sendBtn.Current.IsEnabled } else { $false }
if (-not $sendEnabledAfter) {
  # If the dialog search box held focus, the first click may only blur it. Click once more.
  Click-RectCenter @{ X = ${rx}; Y = ${ry}; Width = ${rw}; Height = ${rh} }
  Start-Sleep -Milliseconds 350
  $parts = Find-FavDialogParts $root
  $sendEnabledAfter = if ($parts.sendBtn) { [bool]$parts.sendBtn.Current.IsEnabled } else { $false }
}
@{
  ok = $true
  headerText = $parts.header.Current.Name
  sendEnabledAfter = $sendEnabledAfter
  msgCount = $parts.msgCount
  msgLast = $parts.msgLast
} | ConvertTo-Json -Compress
`;
  const selData = await runPowerShellAsync(selectScript, {}, { timeoutMs: 10000, signal });
  if (!selData?.ok) {
    await cancelWechatFavoriteDialogAsync({ signal }).catch(() => {});
    return { ok: false, sendAttempted: false, reason: selData?.reason || "favorite_select_failed", error: "选中收藏卡片后弹窗异常，已取消发送。" };
  }
  if (expectedRecipient && !recipientMatches(extractRecipientFromHeader(selData.headerText), expectedRecipient)) {
    await cancelWechatFavoriteDialogAsync({ signal }).catch(() => {});
    return {
      ok: false,
      sendAttempted: false,
      reason: "favorite_recipient_mismatch",
      error: `选中卡片后收件人变为「${extractRecipientFromHeader(selData.headerText) || "未知"}」，与目标「${expectedRecipient}」不一致，已取消发送。`
    };
  }
  if (!selData.sendEnabledAfter) {
    await cancelWechatFavoriteDialogAsync({ signal }).catch(() => {});
    return { ok: false, sendAttempted: false, reason: "favorite_send_button_disabled", error: "选中卡片后「发送」按钮未亮起，已取消发送。" };
  }
  return {
    ok: true,
    sendAttempted: false,
    recipientHeader: headerRecipient,
    sendEnabledBefore: Boolean(data.sendEnabledBefore),
    sendEnabledAfter: Boolean(selData.sendEnabledAfter),
    matchedItem: { category: matched.item.category, title: matched.item.title, rawName: matched.item.rawName },
    beforeMsgCount: Number(selData.msgCount) || 0,
    beforeMsgLast: String(selData.msgLast || "")
  };
}

async function cancelWechatFavoriteDialogAsync({ signal } = {}) {
  const script = `
${UIA_HELPERS_PS}
$ErrorActionPreference = 'SilentlyContinue'
$root = Find-WeixinMainWindow
if (-not $root) { exit 0 }
$parts = Find-FavDialogParts $root
if ($parts.header) { Close-FavDialog $parts }
`;
  await runPowerShellAsync(script, {}, { timeoutMs: 8000, signal }).catch(() => {});
}

async function commitWechatFavoriteDialogAsync({ expectedRecipient, beforeMsgCount = 0, beforeMsgLast = "", signal } = {}) {
  const expectedNorm = normalizeRecipientText(expectedRecipient);
  const expectedBase = normalizeRecipientText(String(expectedRecipient || "").split("@")[0]);
  const script = `
${UIA_HELPERS_PS}
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Find-WeixinMainWindow
if (-not $root) { @{ ok = $false; sendAttempted = $false; reason = 'wechat_window_missing' } | ConvertTo-Json -Compress; exit 0 }
$parts = Find-FavDialogParts $root
if (-not $parts.header -or -not $parts.sendBtn) {
  @{ ok = $false; sendAttempted = $false; reason = 'wechat_favorite_dialog_closed' } | ConvertTo-Json -Compress; exit 0
}
if (-not [bool]$parts.sendBtn.Current.IsEnabled) {
  Close-FavDialog $parts
  @{ ok = $false; sendAttempted = $false; reason = 'favorite_send_button_disabled' } | ConvertTo-Json -Compress; exit 0
}
$headerText = $parts.header.Current.Name
$expNorm = ${psEscape(expectedNorm)}
$expBase = ${psEscape(expectedBase)}
if ($expNorm) {
  $m = [regex]::Match($headerText, '发送收藏给\\s*["“”'']([^"“”'']+)["“”'']')
  $actualRaw = if ($m.Success) { $m.Groups[1].Value.Trim() } else { ($headerText -replace '^发送收藏给\\s*', '').Trim('"', '“', '”', '''', ' ') }
  $actNorm = ($actualRaw -replace '[\\u200B-\\u200F\\u202A-\\u202E\\u2060\\uFEFF\\s]+', '').ToLowerInvariant()
  $actBase = (($actualRaw -split '@')[0] -replace '[\\u200B-\\u200F\\u202A-\\u202E\\u2060\\uFEFF\\s]+', '').ToLowerInvariant()
  $matchedRec = ($actNorm -eq $expNorm) -or ($expBase -and $actBase -eq $expBase)
  if (-not $matchedRec) {
    Close-FavDialog $parts
    @{ ok = $false; sendAttempted = $false; reason = 'favorite_recipient_mismatch'; headerText = $headerText; error = '提交前发现收件人变化，已取消发送。' } | ConvertTo-Json -Compress
    exit 0
  }
}
Click-RectCenter $parts.sendBtn.Current.BoundingRectangle
$closed = $false
$afterCount = 0
$afterLast = ''
for ($t = 0; $t -lt 20; $t++) {
  Start-Sleep -Milliseconds 200
  $check = Find-FavDialogParts $root
  if (-not $check.header) {
    $closed = $true
    $afterCount = $check.msgCount
    $afterLast = $check.msgLast
    break
  }
}
@{
  ok = $true
  sendAttempted = $true
  headerText = $headerText
  closed = $closed
  afterMsgCount = $afterCount
  afterMsgLast = $afterLast
} | ConvertTo-Json -Compress
`;
  const data = await runPowerShellAsync(script, {}, { timeoutMs: 15000, signal });
  if (!data?.ok) {
    return { ok: false, sendAttempted: data?.sendAttempted ?? null, reason: data?.reason || "favorite_commit_failed", error: data?.error || "发送收藏失败。" };
  }
  if (expectedRecipient && !recipientMatches(extractRecipientFromHeader(data.headerText), expectedRecipient)) {
    return { ok: false, sendAttempted: null, reason: "favorite_recipient_mismatch", error: "提交前发现收件人变化，请核对微信。" };
  }
  const verified = Boolean(data.closed && (Number(data.afterMsgCount) > beforeMsgCount || (data.afterMsgLast && data.afterMsgLast !== beforeMsgLast)));
  return verified
    ? { ok: true, sendAttempted: true, verified: true, state: { real_send_status: "sent_verified" } }
    : { ok: false, sendAttempted: true, verified: false, reason: "favorite_outcome_unknown", error: "已点击发送收藏，但未确认聊天列表出现新卡片，请查看微信；软件不会自动重发。" };
}

async function sendWechatFavoriteAsync({
  expectedRecipient,
  favorite,
  dryRun = false,
  forceSearch = false,
  onPrepared,
  onClicked,
  isExecutionAllowed = () => true,
  signal
} = {}) {
  const prep = await prepareWechatFavoriteDialogAsync({ expectedRecipient, favorite, forceSearch, signal });
  if (!prep.ok) return prep;

  if (dryRun) {
    await cancelWechatFavoriteDialogAsync({ signal });
    return {
      ok: true,
      dryRun: true,
      sendAttempted: false,
      recipientHeader: prep.recipientHeader,
      sendEnabledBefore: prep.sendEnabledBefore,
      sendEnabledAfter: prep.sendEnabledAfter,
      matchedItem: prep.matchedItem
    };
  }

  if (!isExecutionAllowed()) {
    await cancelWechatFavoriteDialogAsync({ signal });
    return { ok: false, sendAttempted: false, blocked_reason: "workflow_paused", reason: "workflow_paused", error: "已暂停，未发送收藏卡片。" };
  }

  if (typeof onPrepared === "function") await onPrepared();
  const committed = await commitWechatFavoriteDialogAsync({
    expectedRecipient,
    beforeMsgCount: prep.beforeMsgCount,
    beforeMsgLast: prep.beforeMsgLast,
    signal
  });
  if (committed.sendAttempted === true && typeof onClicked === "function") await onClicked();
  return committed;
}

module.exports = {
  FAVORITE_CATEGORIES,
  parseFavoriteItemName,
  deriveFavoriteQuery,
  extractRecipientFromHeader,
  recipientMatches,
  matchFavoriteItem,
  listWechatFavoritesAsync,
  sendWechatFavoriteAsync,
  cancelWechatFavoriteDialogAsync
};
