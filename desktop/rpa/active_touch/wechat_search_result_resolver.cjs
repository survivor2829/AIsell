const crypto = require("node:crypto");

const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const EVIDENCE_BOUNDARIES = ["常用", "最常使用", "联系人", "最近联系人", "好友", "搜一搜", "网络搜索", "搜索网络", "搜索网络结果"];

function editDistance(left, right) {
  const target = [...right];
  let row = Array.from({ length: target.length + 1 }, (_, index) => index);
  for (const [index, character] of [...left].entries()) {
    const next = [index + 1];
    for (let column = 1; column <= target.length; column += 1) {
      next[column] = Math.min(next[column - 1] + 1, row[column] + 1,
        row[column - 1] + (character === target[column - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[target.length];
}

function unicodeClass(character) {
  if (!character) return "empty";
  if (/\p{Script=Han}/u.test(character)) return "han";
  if (/\p{L}/u.test(character)) return "letter";
  if (/\p{N}/u.test(character)) return "number";
  if (/\p{P}/u.test(character)) return "punctuation";
  if (/\p{S}/u.test(character)) return "symbol";
  return "other";
}

// A "微信号：…" line that is not the query: how far it is, without its text. A
// customer computer (1.2.55, 2026-11-05) showed the contact's ID line yet stopped
// as search-r015, and the capsule could not tell an OCR misread from a stale ID.
function wechatIdComparison(candidate, identity) {
  if (identity?.queryType !== "wechat_id") return {};
  const value = wechatIdLabelValue(candidate);
  if (value === null) return {};
  const id = [...value], query = [...normalized(identity.query)];
  const index = id.findIndex((character, position) => character !== query[position]);
  const first = index < 0 ? (id.length === query.length ? -1 : id.length) : index;
  return {
    id_length: id.length, query_length: query.length,
    id_query_distance: Math.min(9, editDistance(value, normalized(identity.query))),
    ...(first >= 0 ? { id_first_mismatch: { index: first, query_class: unicodeClass(query[first]), ocr_class: unicodeClass(id[first]) } } : {})
  };
}

function searchObservationEvidence(observation, identity) {
  const visual = Array.isArray(observation.visualCandidates) ? observation.visualCandidates : [];
  const uia = Array.isArray(observation.uiaCandidates) ? observation.uiaCandidates : [];
  const web = Array.isArray(observation.webSearchCandidates) ? observation.webSearchCandidates : [];
  const box = (candidate) => {
    const text = normalized(candidate?.text || candidate?.name || "");
    const characters = [...text];
    return {
      left: Number(candidate?.left), top: Number(candidate?.top), right: Number(candidate?.right), bottom: Number(candidate?.bottom),
      char_count: characters.length, first_class: unicodeClass(characters[0]), last_class: unicodeClass(characters.at(-1)),
      boundary_distance: EVIDENCE_BOUNDARIES.map((label) => editDistance(text, label)),
      starts_with_wechat_id: text.startsWith("微信号"), contains_network_lookup: text.includes("网络查找"),
      equals_query: text === normalized(identity.query),
      ...wechatIdComparison(candidate, identity)
    };
  };
  const ocrBoxes = [...visual, ...web].map(box);
  const candidateSet = [...uia, ...visual, ...web].map(box);
  const boundaryTops = [...web, ...visual.filter((candidate) => isNetworkSearchLabel(candidate, String(identity.query || "")))]
    .map((candidate) => Number(candidate?.top)).filter(Number.isFinite);
  const crop = observation.cropBounds;
  return {
    search_mode: identity.queryType === "wechat_id" ? "wechat_id" : "name",
    capture_source: observation.captureSource === "popup" ? "popup" : "formula_fallback",
    popup_bounds: observation.popupBounds ? {
      left: Number(observation.popupBounds.left), top: Number(observation.popupBounds.top),
      right: Number(observation.popupBounds.right), bottom: Number(observation.popupBounds.bottom)
    } : null,
    popup_dpi: Number.isFinite(Number(observation.popupDpi)) && Number(observation.popupDpi) > 0 ? Number(observation.popupDpi) : null,
    popup_candidate_count: Number.isFinite(observation.popupCandidateCount) ? observation.popupCandidateCount : 0,
    search_columns: [...visual, ...web].flatMap((line) => (Array.isArray(line.words) ? line.words : [])
      .filter((word) => normalized(word.text).startsWith("搜"))
      .map((word) => Number(observation.popupDpi) > 0 && observation.popupBounds
        ? (Number(word.left) - Number(observation.popupBounds.left)) * 96 / Number(observation.popupDpi) : null))
      .filter(Number.isFinite),
    ocr_box_count: ocrBoxes.length,
    ocr_boxes: ocrBoxes,
    crop_bounds: crop ? { left: Number(crop.left), top: Number(crop.top), right: Number(crop.right), bottom: Number(crop.bottom) } : null,
    web_search_top_reported: observation.webSearchTop == null ? null : Number(observation.webSearchTop),
    web_search_boundary_tops: boundaryTops,
    web_search_top_detected: boundaryTops.length ? Math.min(...boundaryTops) : null,
    bottom_gap: crop && ocrBoxes.length ? Number(crop.bottom) - Math.max(...ocrBoxes.map((item) => item.bottom)) : null,
    // "微信号：…" captions the chat-title reader read again, and how many of those readings were used.
    line_ocr_id_rows: Number.isInteger(observation.lineOcrIdRows) ? observation.lineOcrIdRows : null,
    line_ocr_id_replaced: Number.isInteger(observation.lineOcrIdReplaced) ? observation.lineOcrIdReplaced : null,
    line_ocr_id_errors: Number.isInteger(observation.lineOcrIdErrors) ? observation.lineOcrIdErrors : null,
    line_ocr_id_error: /^[A-Za-z][A-Za-z0-9]{0,59}$/u.test(String(observation.lineOcrIdError || "")) ? observation.lineOcrIdError : "",
    candidate_set_hash: hash(JSON.stringify(candidateSet))
  };
}

// WeChat in Traditional Chinese labels its search popup differently. Folding those phrases to
// the Simplified labels keeps every comparison below language-independent.
const TRADITIONAL_LABELS = Object.freeze([
  ["搜尋網路結果", "搜索网络结果"], ["網路搜尋", "网络搜索"], ["搜尋網路", "搜索网络"], ["網路查找", "网络查找"],
  ["微信號", "微信号"], ["最近聯絡人", "最近联系人"], ["聯絡人", "联系人"], ["群組", "群聊"],
  ["聊天紀錄", "聊天记录"], ["聊天記錄", "聊天记录"], ["公眾號", "公众号"], ["小程式", "小程序"], ["檔案傳輸", "文件传输"], ["檔案", "文件"]
]);

function normalized(value) {
  let text = String(value ?? "").normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
  for (const [traditional, simplified] of TRADITIONAL_LABELS) text = text.split(traditional).join(simplified);
  // WeChat 4.2 OCR reads the gray label as "微信．号"; it is still the label.
  // Field 2026-12-22: 徵信号, 搜索网疳结果 and 网络过找微信号 are misreadings of these fixed captions.
  return text.replace(/微信[.·・。,，]号/gu, "微信号").replace(/^[徵徽]信号/u, "微信号")
    .replace(/搜索网.结果/gu, "搜索网络结果").replace(/网络.找微信号/gu, "网络查找微信号");
}

function distinctCandidates(candidates) {
  const seen = new Set();
  const items = Array.isArray(candidates) ? candidates : (candidates && typeof candidates === "object" ? [candidates] : []);
  return items.filter((candidate) => {
    const x = Math.round(Number(candidate?.x));
    const y = Math.round(Number(candidate?.y));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const key = `${x}:${y}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function matchesIdentity(candidate, query, expectedName) {
  const text = normalized(`${candidate?.name || ""} ${candidate?.automationId || ""} ${candidate?.text || ""}`);
  const identities = [expectedName, query].map(normalized).filter((value) => value.length >= 2);
  return identities.some((identity) => text.includes(identity));
}

function candidateName(candidate) {
  const explicit = candidate?.displayName || candidate?.nickname || candidate?.name || candidate?.title;
  return normalized(explicit || "");
}

function hasNameConflict(candidate, siblings, expectedName, query) {
  const expected = normalized(expectedName);
  if (!expected) return false;
  const target = candidateName(candidate);
  const nearby = [candidate, ...(Array.isArray(siblings) ? siblings : [])].filter((item, index, all) => all.indexOf(item) === index);
  return nearby.some((item) => {
    const explicit = candidateName(item);
    if (!explicit || explicit === expected || explicit.includes(expected) || expected.includes(explicit)) return false;
    const text = normalized(item?.text || "");
    if (!text || text.includes(normalized(query)) || text.includes("微信号") || text.includes("wechatid")) return false;
    return explicit === text || text.includes(explicit);
  }) || (target && target !== expected && !target.includes(expected) && !expected.includes(target));
}

function isNetworkLookupText(value) {
  return normalized(value).includes("网络查找微信号");
}

function isNetworkLookupCandidate(candidate) {
  return isNetworkLookupText(`${candidate?.name || ""} ${candidate?.automationId || ""} ${candidate?.text || ""}`);
}

function hasValidBounds(candidate) {
  const left = Number(candidate?.left);
  const top = Number(candidate?.top);
  const right = Number(candidate?.right);
  const bottom = Number(candidate?.bottom);
  const x = Number(candidate?.x);
  const y = Number(candidate?.y);
  return [left, top, right, bottom, x, y].every(Number.isFinite)
    && right > left
    && bottom > top
    && x >= left
    && x <= right
    && y >= top
    && y <= bottom;
}

function validRectangle(value) {
  const left = Number(value?.left);
  const top = Number(value?.top);
  const right = Number(value?.right);
  const bottom = Number(value?.bottom);
  return [left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top
    ? { left, top, right, bottom }
    : null;
}

function isInside(candidate, bounds) {
  return Number(candidate.left) >= bounds.left && Number(candidate.top) >= bounds.top
    && Number(candidate.right) <= bounds.right && Number(candidate.bottom) <= bounds.bottom;
}

function sharesVisualRow(left, right) {
  if (!hasValidBounds(left) || !hasValidBounds(right)) return false;
  const overlap = Math.min(Number(left.bottom), Number(right.bottom)) - Math.max(Number(left.top), Number(right.top));
  const minimumHeight = Math.min(Number(left.bottom) - Number(left.top), Number(right.bottom) - Number(right.top));
  const horizontalGap = Math.max(0, Number(left.left) - Number(right.right), Number(right.left) - Number(left.right));
  return overlap >= minimumHeight / 2 && horizontalGap <= Math.max(36, minimumHeight * 3);
}

function sharesCompactLocalSurface(left, right) {
  if (!hasValidBounds(left) || !hasValidBounds(right)) return false;
  const horizontalOverlap = Math.min(Number(left.right), Number(right.right)) - Math.max(Number(left.left), Number(right.left));
  const minimumWidth = Math.min(Number(left.right) - Number(left.left), Number(right.right) - Number(right.left));
  const verticalGap = Math.max(0, Number(left.top) - Number(right.bottom), Number(right.top) - Number(left.bottom));
  const minimumHeight = Math.min(Number(left.bottom) - Number(left.top), Number(right.bottom) - Number(right.top));
  return horizontalOverlap >= minimumWidth / 2 && verticalGap <= Math.max(18, minimumHeight);
}

function sharesLocalResultColumn(left, right) {
  if (!hasValidBounds(left) || !hasValidBounds(right)) return false;
  const horizontalOverlap = Math.min(Number(left.right), Number(right.right)) - Math.max(Number(left.left), Number(right.left));
  const minimumWidth = Math.min(Number(left.right) - Number(left.left), Number(right.right) - Number(right.left));
  return horizontalOverlap >= minimumWidth / 2;
}

function networkLookupRowCandidates(candidates, query) {
  const sorted = [...candidates].sort((left, right) => Number(left.top) - Number(right.top) || Number(left.left) - Number(right.left));
  const blocked = new Set();
  const queryText = normalized(query);
  for (const [index, anchor] of sorted.entries()) {
    if (!normalized(anchor.text).includes("网络查找")) continue;
    const surface = [anchor];
    let combined = normalized(anchor.text);
    let previous = anchor;
    for (const candidate of sorted.slice(index + 1)) {
      if (!sharesVisualRow(previous, candidate) && !followsIdentityFragment(previous, candidate)) break;
      surface.push(candidate);
      combined += normalized(candidate.text);
      previous = candidate;
      if (combined.includes("网络查找微信号") && (!queryText || combined.includes(queryText))) break;
    }
    if (combined.includes("网络查找微信号")) surface.forEach((candidate) => blocked.add(candidate));
  }
  return blocked;
}

function labelledWechatId(candidate) {
  const match = normalized(candidate?.text).match(/^(?:微信号|微信id|wechatid)[:：]?(.+)$/u);
  return match?.[1] || "";
}

function wechatIdLabelValue(candidate) {
  const match = normalized(candidate?.text).match(/^(?:微信号|微信id|wechatid)[:：]?(.*)$/u);
  return match ? match[1] : null;
}

function followsIdentityFragment(previous, candidate) {
  const overlap = Math.min(Number(previous.bottom), Number(candidate.bottom))
    - Math.max(Number(previous.top), Number(candidate.top));
  const previousHeight = Number(previous.bottom) - Number(previous.top);
  const candidateHeight = Number(candidate.bottom) - Number(candidate.top);
  const scale = Math.max(previousHeight, candidateHeight);
  const sameLine = overlap >= Math.min(previousHeight, candidateHeight) / 2
    && Number(candidate.left) >= Number(previous.left)
    && Number(candidate.left) - Number(previous.right) <= scale * 2.5;
  const verticalGap = Number(candidate.top) - Number(previous.bottom);
  const stacked = verticalGap >= -scale / 4
    && verticalGap <= scale * 1.5
    && Number(candidate.left) <= Number(previous.right) + scale * 2.5
    && Number(candidate.right) >= Number(previous.left) - scale;
  return sameLine || stacked;
}

function labelledWechatIdCandidates(candidates, query, webSearchTop) {
  const target = normalized(query);
  const labelled = candidates.filter((candidate) => wechatIdLabelValue(candidate) !== null);
  return labelled.map((anchor) => {
    let value = wechatIdLabelValue(anchor);
    if (!target || value === target || !target.startsWith(value)) return anchor;
    let previous = anchor;
    const acceptedFragments = [];
    const fragments = candidates
      .filter((candidate) => candidate !== anchor
        && wechatIdLabelValue(candidate) === null
        && Number(candidate.bottom) <= webSearchTop
        && (Number(candidate.top) >= Number(anchor.top) - (Number(anchor.bottom) - Number(anchor.top)) / 4))
      .sort((left, right) => Number(left.top) - Number(right.top) || Number(left.left) - Number(right.left));
    for (const fragment of fragments) {
      if (!followsIdentityFragment(previous, fragment)) continue;
      const next = value + normalized(fragment.text);
      if (!target.startsWith(next)) continue;
      value = next;
      previous = fragment;
      acceptedFragments.push(fragment);
      if (value === target) {
        return {
          ...anchor,
          text: `${anchor.text}${acceptedFragments.map((item) => item.text).join("")}`,
          right: Math.max(Number(anchor.right), Number(fragment.right)),
          bottom: Math.max(Number(anchor.bottom), Number(fragment.bottom)),
          reconstructed: true
        };
      }
    }
    return anchor;
  });
}

// The OCR worker matches raw screen text, so it also needs the Traditional spellings.
const NETWORK_SEARCH_LABELS = Object.freeze(["搜一搜", "网络搜索", "搜索网络", "搜索网络结果", "網路搜尋", "搜尋網路", "搜尋網路結果"]);

function isNetworkSearchLabel(candidate, query) {
  const text = normalized(candidate?.text).replace(/^[^\p{L}\p{N}]{1,2}/u, "");
  const expectedQuery = normalized(query);
  for (const label of NETWORK_SEARCH_LABELS) {
    if (text === label || (expectedQuery && text === `${label}${expectedQuery}`)) return true;
  }
  return false;
}

function isLocalContactSection(value) {
  const text = normalized(value);
  return /^.?常.{0,2}用$/u.test(text) || ["联系人", "最近联系人", "好友"].includes(text);
}

function isOtherSearchSection(value) {
  return ["群聊", "聊天记录", "公众号", "小程序", "文件", "文件传输"].includes(normalized(value).replace(/^[^\p{L}\p{N}]{1,2}/u, ""));
}

function composesNetworkEcho(candidate, webCandidate) {
  const verticalOverlap = Math.min(Number(candidate.bottom), Number(webCandidate.bottom))
    - Math.max(Number(candidate.top), Number(webCandidate.top));
  const horizontalOverlap = Math.min(Number(candidate.right), Number(webCandidate.right))
    - Math.max(Number(candidate.left), Number(webCandidate.left));
  const horizontalGap = Math.max(0, Number(candidate.left) - Number(webCandidate.right), Number(webCandidate.left) - Number(candidate.right));
  const verticalGap = Math.max(0, Number(candidate.top) - Number(webCandidate.bottom), Number(webCandidate.top) - Number(candidate.bottom));
  const minimumHeight = Math.min(Number(candidate.bottom) - Number(candidate.top), Number(webCandidate.bottom) - Number(webCandidate.top));
  const minimumWidth = Math.min(Number(candidate.right) - Number(candidate.left), Number(webCandidate.right) - Number(webCandidate.left));
  const sameLine = verticalOverlap >= minimumHeight / 2 && horizontalGap <= Math.max(12, minimumHeight);
  // Current WeChat may render "搜索网络结果" as a section header and the
  // echoed query on the following row.  Treat only a tightly bounded exact
  // query directly below that verified header as part of the web section.
  const tightlyStacked = Number(candidate.top) >= Number(webCandidate.top)
    && horizontalOverlap >= minimumWidth / 2
    && verticalGap <= Math.max(48, minimumHeight * 2);
  return sameLine || tightlyStacked;
}

function isNearbyLocalResult(candidate, webSearchCandidates, webSearchTop) {
  const height = Number(candidate.bottom) - Number(candidate.top);
  if (Number(candidate.bottom) > webSearchTop || webSearchTop - Number(candidate.bottom) > Math.max(72, height * 3)) return false;
  return webSearchCandidates.some((webCandidate) => {
    const overlap = Math.min(Number(candidate.right), Number(webCandidate.right))
      - Math.max(Number(candidate.left), Number(webCandidate.left));
    return overlap > 0;
  });
}

function uniqueCompactLocalSurface(visualCandidates, webSearchTop, query, expectedName) {
  const nearby = visualCandidates.filter((candidate) => {
    const height = Number(candidate.bottom) - Number(candidate.top);
    return Number(candidate.bottom) <= webSearchTop
      && webSearchTop - Number(candidate.bottom) <= Math.max(72, height * 3);
  })
    .sort((left, right) => Number(left.top) - Number(right.top));
  if (!nearby.length) return null;

  const groups = [];
  for (const candidate of nearby) {
    const current = groups.at(-1);
    const height = Number(candidate.bottom) - Number(candidate.top);
    const gapLimit = Math.max(10, Math.min(18, height * 0.6));
    if (!current || Number(candidate.top) - current.bottom > gapLimit) {
      groups.push({ items: [candidate], bottom: Number(candidate.bottom) });
    } else {
      current.items.push(candidate);
      current.bottom = Math.max(current.bottom, Number(candidate.bottom));
    }
  }
  if (groups.length !== 1) return null;

  const items = groups[0].items;
  const combinedText = items.map((candidate) => String(candidate.text || "")).join(" ");
  if (isNetworkLookupText(combinedText)) return null;
  const bareQueryCandidate = items.find((candidate) => normalized(candidate.text) === normalized(query));
  if (bareQueryCandidate && !items.some((candidate) => candidate !== bareQueryCandidate
    && matchesIdentity(candidate, "", expectedName)
    && sharesCompactLocalSurface(candidate, bareQueryCandidate))) return null;
  const left = Math.min(...items.map((candidate) => Number(candidate.left)));
  const top = Math.min(...items.map((candidate) => Number(candidate.top)));
  const right = Math.max(...items.map((candidate) => Number(candidate.right)));
  const bottom = Math.max(...items.map((candidate) => Number(candidate.bottom)));
  return {
    text: items.map((candidate) => String(candidate.text || "")).join(" "),
    left,
    top,
    right,
    bottom,
    x: Math.round((left + right) / 2),
    y: Math.round((top + bottom) / 2)
  };
}

function mergeVisualLines(candidates) {
  const lines = [];
  for (const candidate of [...candidates].sort((left, right) => Number(left.top) - Number(right.top) || Number(left.left) - Number(right.left))) {
    const line = lines.find((item) => item.items.some((existing) => sharesVisualRow(existing, candidate)));
    if (!line) {
      lines.push({ items: [candidate] });
      continue;
    }
    line.items.push(candidate);
  }
  return lines.map(({ items }) => {
    const ordered = [...items].sort((left, right) => Number(left.left) - Number(right.left));
    const left = Math.min(...ordered.map((item) => Number(item.left)));
    const top = Math.min(...ordered.map((item) => Number(item.top)));
    const right = Math.max(...ordered.map((item) => Number(item.right)));
    const bottom = Math.max(...ordered.map((item) => Number(item.bottom)));
    return {
      text: ordered.map((item) => String(item.text || "")).join(" "),
      left, top, right, bottom,
      x: Math.round((left + right) / 2),
      y: Math.round((top + bottom) / 2)
    };
  }).sort((left, right) => left.top - right.top || left.left - right.left);
}

function uniqueWechatIdLocalSurface(candidates, webCandidate, query) {
  let lines = mergeVisualLines(candidates.filter((candidate) => !isLocalContactSection(candidate.text)));
  if (!lines.length) return null;

  // OCR may miss the section caption text while preserving its geometry. A
  // caption sits on the popup's left edge and the actual contact row is
  // indented by roughly one text height. This is DPI-relative and does not
  // depend on a particular Windows scale or WeChat window size.
  if (lines.length > 1) {
    const first = lines[0];
    const second = lines[1];
    const firstHeight = first.bottom - first.top;
    if (first.left <= Number(webCandidate.left) + firstHeight
      && second.left - first.left >= firstHeight * 0.75
      && first.right - first.left < second.right - second.left) lines = lines.slice(1);
  }

  // One friend row has at most a display-name baseline and one secondary
  // baseline. OCR can split either baseline into many fragments; those were
  // merged above. More than two baselines can conceal a second contact.
  if (!lines.length || lines.length > 2) return null;
  const queryText = normalized(query);
  if (lines.length === 1 && normalized(lines[0].text) === queryText) return null;
  if (lines.length === 2) {
    const firstHeight = lines[0].bottom - lines[0].top;
    const secondHeight = lines[1].bottom - lines[1].top;
    const gap = lines[1].top - lines[0].bottom;
    if (gap > Math.max(firstHeight, secondHeight) * 1.75) return null;
  }
  const left = Math.min(...lines.map((line) => line.left));
  const top = Math.min(...lines.map((line) => line.top));
  const right = Math.max(...lines.map((line) => line.right));
  const bottom = Math.max(...lines.map((line) => line.bottom));
  return {
    text: lines.map((line) => line.text).join(" "),
    left, top, right, bottom,
    x: lines[0].x,
    y: lines[0].y
  };
}

// WeChat 4's own result rows (UI Automation, named by the display name; wechat_window_driver.cjs): the one
// row named exactly this person under a contact heading (最常使用 / 联系人). A group, a 公众号 or a chat-history
// row of the same name never counts; two such contact rows or none leave it to the rules below. The mode is
// not one the chat is trusted on: the title is checked after the click (state_machine.cjs).
const LOCAL_CELL_SECTIONS = new Set(["最常使用", "联系人"]);
function exactNameCell(observation, expectedName) {
  const expected = normalized(expectedName);
  if (!expected) return null;
  const cells = (Array.isArray(observation.cellCandidates) ? observation.cellCandidates : [])
    .filter((cell) => cell && Number.isFinite(Number(cell.x)) && Number.isFinite(Number(cell.y)) && !isNetworkLookupCandidate(cell)
      && LOCAL_CELL_SECTIONS.has(String(cell.section || "").trim()));
  const exact = cells.filter((cell) => normalized(cell.name) === expected);
  return exact.length === 1 ? exact[0] : null;
}

function resolveBaselineObservation(observation = {}, identity = {}) {
  const reject = (rule_id, reason = "search_result_identity_unverified") => ({
    status: reason === "exact_search_result_not_found" ? "not_found" : "unverified", reason, rule_id,
    diagnostics: { rule_id, candidate_count: distinctCandidates(observation.uiaCandidates).length,
      visual_candidate_count: Array.isArray(observation.visualCandidates) ? observation.visualCandidates.length : 0,
      ocr_ok: observation.ocrOk === true, ...(rule_id === "search-r008" ? searchObservationEvidence(observation, identity) : {}) }
  });
  const query = String(identity.query ?? "").trim();
  const expectedName = String(identity.expectedName ?? "").trim();
  const wechatIdSearch = identity.queryType === "wechat_id";
  const uiaCandidates = distinctCandidates(observation.uiaCandidates).filter((candidate) => !isNetworkLookupCandidate(candidate));
  if (uiaCandidates.length === 1) {
    if (wechatIdSearch) return { status: "selected", mode: "unique_local_wechat_id_uia", candidate: uiaCandidates[0] };
    return matchesIdentity(uiaCandidates[0], "", expectedName) && !hasNameConflict(uiaCandidates[0], [], expectedName, query)
      ? { status: "selected", mode: "unique_local_uia", candidate: uiaCandidates[0] }
      : reject(hasNameConflict(uiaCandidates[0], [], expectedName, query) ? "search-r016" : "search-r001", hasNameConflict(uiaCandidates[0], [], expectedName, query) ? "wechat_id_name_conflict" : "search_result_identity_unverified");
  }
  if (uiaCandidates.length > 1) {
    if (wechatIdSearch) return reject("search-r002");
    const matches = uiaCandidates.filter((candidate) => matchesIdentity(candidate, "", expectedName));
    return matches.length === 1 && !hasNameConflict(matches[0], uiaCandidates, expectedName, query)
      ? { status: "selected", mode: "identity_matched_uia", candidate: matches[0] }
      : reject(matches.length === 0 ? "search-r001" : "search-r002");
  }

  const cropBounds = validRectangle(observation.cropBounds);
  const visualItems = Array.isArray(observation.visualCandidates) ? observation.visualCandidates
    : observation.visualCandidates && typeof observation.visualCandidates === "object" ? [observation.visualCandidates] : [];
  const webItems = Array.isArray(observation.webSearchCandidates) ? observation.webSearchCandidates
    : observation.webSearchCandidates && typeof observation.webSearchCandidates === "object" ? [observation.webSearchCandidates] : [];
  if (observation.ocrOk !== true || !cropBounds
    || [...visualItems, ...webItems].some((candidate) => !hasValidBounds(candidate) || !isInside(candidate, cropBounds))) {
    return reject(observation.ocrOk !== true ? "search-r003" : !cropBounds ? "search-r004"
      : [...visualItems, ...webItems].some(candidate => !hasValidBounds(candidate)) ? "search-r005" : "search-r006");
  }
  const observedVisualCandidates = distinctCandidates(visualItems);
  const networkLookupCandidates = networkLookupRowCandidates(observedVisualCandidates, query);
  const visualCandidates = observedVisualCandidates.filter((candidate) => !networkLookupCandidates.has(candidate));
  const webSearchCandidates = distinctCandidates([
    ...webItems,
    ...visualCandidates.filter((candidate) => isNetworkSearchLabel(candidate, query))
  ]);
  const webSearchTop = webSearchCandidates.length
    ? Math.min(...webSearchCandidates.map((candidate) => Number(candidate.top)))
    : cropBounds.bottom;
  const localVisualCandidates = visualCandidates.filter((candidate) => Number(candidate.bottom) <= webSearchTop);
  if (wechatIdSearch) {
    const reportedTop = observation.webSearchTop;
    if (webSearchCandidates.length > 1 || (webSearchCandidates.length && (webSearchCandidates.some((candidate) => !isNetworkSearchLabel(candidate, query))
      || (reportedTop !== null && reportedTop !== undefined && reportedTop !== "" && Number(reportedTop) !== webSearchTop)
      || webSearchTop < cropBounds.top || webSearchTop >= cropBounds.bottom))) return reject("search-r011");
    if (!webSearchCandidates.length) return reject("search-r008");
    const contactHeader = localVisualCandidates.find((candidate) => isLocalContactSection(candidate.text));
    const sectionStart = contactHeader ? Number(contactHeader.bottom) : cropBounds.top;
    const nextSectionTop = Math.min(webSearchTop, ...[
      ...localVisualCandidates.filter((candidate) => Number(candidate.top) > sectionStart && isOtherSearchSection(candidate.text)),
      ...networkLookupCandidates
    ].map((candidate) => Number(candidate.top)));
    const webCandidate = webSearchCandidates[0];
    // Once the single network-search boundary is proven, the local popup is the
    // vertically bounded area above it in the same visual column. This removes
    // the old dependency on OCR reading "most used", the gray WeChat ID, or the
    // conversation title while still excluding chat-pane text and later sections.
    const sectionCandidates = localVisualCandidates.filter((candidate) => Number(candidate.top) >= sectionStart
      && Number(candidate.bottom) <= nextSectionTop
      && sharesLocalResultColumn(candidate, webCandidate)
      && !isOtherSearchSection(candidate.text));
    if (sectionCandidates.filter((candidate) => labelledWechatId(candidate)).length > 1) return reject("search-r007");
    const localSurface = uniqueWechatIdLocalSurface(sectionCandidates, webCandidate, query);
    if (localSurface) return { status: "selected", mode: "unique_local_wechat_id_visual", candidate: localSurface };
    const sectionIdRows = sectionCandidates.filter((candidate) => wechatIdLabelValue(candidate) !== null);
    if (sectionIdRows.length > 1) return reject("search-r007");
    const foldedQuery = foldedWechatId(query);
    if (sectionIdRows.length === 1 && foldedQuery.length >= 6 && sectionCandidates.length <= 4
      && !sectionCandidates.some((candidate) => isUnsafeVisualText(candidate.text))) {
      const labelValue = wechatIdLabelValue(sectionIdRows[0]);
      if (labelValue && !hasNameConflict(sectionIdRows[0], sectionCandidates, expectedName, query)) {
        if (normalized(labelValue) === normalized(query)) {
          return { status: "selected", mode: "exact_wechat_id_visual", candidate: sectionIdRows[0] };
        }
        if (foldedWechatId(labelValue) === foldedQuery) {
          return { status: "selected", mode: "sectioned_wechat_id_near", candidate: sectionIdRows[0],
            diagnostics: { rule_id: "search-id-folded", id_query_folded_match: true } };
        }
      }
    }
    if (!localVisualCandidates.length) return reject("search-r015", "exact_search_result_not_found");
    return reject(webSearchCandidates.length ? "search-r019" : "search-r008");
  }
  const labelledAcrossCrop = labelledWechatIdCandidates(localVisualCandidates, query, webSearchTop)
    .filter((candidate) => labelledWechatId(candidate));
  const exactLabelledAcrossCrop = labelledAcrossCrop.filter((candidate) => labelledWechatId(candidate) === normalized(query));
  if (exactLabelledAcrossCrop.length === 1) {
    const siblings = localVisualCandidates.filter((candidate) => candidate !== exactLabelledAcrossCrop[0]
      && (sharesVisualRow(candidate, exactLabelledAcrossCrop[0]) || sharesCompactLocalSurface(candidate, exactLabelledAcrossCrop[0])));
    if (hasNameConflict(exactLabelledAcrossCrop[0], siblings, expectedName, query)) return reject("search-r016", "wechat_id_name_conflict");
    return { status: "selected", mode: "exact_wechat_id_visual", candidate: exactLabelledAcrossCrop[0] };
  }
  if (labelledAcrossCrop.length === 1) {
    return { status: "selected", mode: "unique_local_visual", candidate: labelledAcrossCrop[0] };
  }
  if (labelledAcrossCrop.length > 1) {
    return reject("search-r007");
  }
  if (!webSearchCandidates.length || webSearchCandidates.some((candidate) => !isNetworkSearchLabel(candidate, query))) {
    return reject(!webSearchCandidates.length ? "search-r008" : "search-r009");
  }
  const hasReportedWebSearchTop = observation.webSearchTop !== null
    && observation.webSearchTop !== undefined
    && observation.webSearchTop !== "";
  const reportedWebSearchTop = Number(observation.webSearchTop);
  if ((hasReportedWebSearchTop && (!Number.isFinite(reportedWebSearchTop) || reportedWebSearchTop !== webSearchTop))
    || webSearchTop < cropBounds.top || webSearchTop >= cropBounds.bottom) {
    return reject(hasReportedWebSearchTop && !Number.isFinite(reportedWebSearchTop) ? "search-r010"
      : hasReportedWebSearchTop && reportedWebSearchTop !== webSearchTop ? "search-r011" : "search-r012");
  }
  const labelledCandidates = labelledWechatIdCandidates(localVisualCandidates, query, webSearchTop)
    .filter((candidate) => labelledWechatId(candidate));
  const exactLabelledCandidates = labelledCandidates.filter((candidate) => labelledWechatId(candidate) === normalized(query));
  const exactLocalCandidates = exactLabelledCandidates.filter((candidate) => Number(candidate.bottom) <= webSearchTop);
  if (exactLocalCandidates.length === 1 && labelledCandidates.length === 1) {
    return { status: "selected", mode: "exact_wechat_id_visual", candidate: exactLocalCandidates[0] };
  }
  const localLabelledCandidates = labelledCandidates.filter((candidate) => Number(candidate.bottom) <= webSearchTop);
  if (localLabelledCandidates.length === 1 && labelledCandidates.length === 1) {
    return { status: "selected", mode: "unique_local_visual", candidate: localLabelledCandidates[0] };
  }
  const queryEcho = normalized(query);
  const exactUnlabelledLocalCandidates = localVisualCandidates.filter((candidate) => normalized(candidate?.text) === queryEcho
    && !webSearchCandidates.some((webCandidate) => composesNetworkEcho(candidate, webCandidate))
    && isNearbyLocalResult(candidate, webSearchCandidates, webSearchTop)
    && localVisualCandidates.some((other) => other !== candidate
      && normalized(other?.text) !== queryEcho
      && matchesIdentity(other, "", expectedName)
      && sharesCompactLocalSurface(other, candidate)));
  if (labelledCandidates.length === 0 && exactUnlabelledLocalCandidates.length === 1) {
    return { status: "selected", mode: "exact_wechat_id_local_visual", candidate: exactUnlabelledLocalCandidates[0] };
  }
  const uniqueLocalSurface = labelledCandidates.length === 0
    ? uniqueCompactLocalSurface(localVisualCandidates, webSearchTop, query, expectedName)
    : null;
  if (uniqueLocalSurface) {
    return { status: "selected", mode: "unique_local_surface_visual", candidate: uniqueLocalSurface };
  }
  const unexplainedCandidates = localVisualCandidates.filter((candidate) => normalized(candidate?.text) !== queryEcho
    || !webSearchCandidates.some((webCandidate) => composesNetworkEcho(candidate, webCandidate)));
  if (labelledCandidates.length > 0 || unexplainedCandidates.length > 0) {
    return reject(labelledCandidates.length > 0 ? "search-r013" : "search-r014");
  }
  return reject("search-r015", "exact_search_result_not_found");
}

const POPUP_NETWORK_LABEL = "搜索网络结果";
const isUnsafeVisualText = (value) => normalized(value).includes("查找")
  || (normalized(value).includes("微信号") && !normalized(value).startsWith("微信号"));
// A WeChat ID is letters, digits, "_" and "-": any other character OCR adds to
// the gray ID line (a stray "." or ")") is noise, not a different ID.
const foldedWechatId = (value) => normalized(value).replace(/[^a-z0-9_|\-]/gu, "").replace(/[|il1]/gu, "1").replace(/[o0]/gu, "0");

// Name searches: OCR reads a long name cut with "…" (as junk like "“."), and "-" as "一"
// or "·", so no row matched exactly and Enter opened whatever came first: on the
// customer computer (1.2.72, 2026-11-07) that was another chat, every time. Click the
// one row that is the start of the name instead; the opened chat title is still checked.
const NAME_PREFIX_OVERRIDABLE_RULES = new Set(["search-r008", "search-r014", "search-r015", "search-r019", "search-r022"]);
const DASH_LIKE = /[-‐‑‒–—―－]/u;
function foldDisplayName(value, expectedHasDash) {
  let text = normalized(value);
  if (expectedHasDash) text = text.replace(/[一·・•]/gu, "");
  return text.replace(/[\p{P}\p{S}]/gu, "");
}
function stripAvatarFromLine(line, column, onUnsegmented) {
  if (!line) return null;
  if (isLocalContactSection(line.text) || isOtherSearchSection(line.text)
    || normalized(line.text).endsWith(POPUP_NETWORK_LABEL) || isNetworkLookupText(line.text)) return line;
  const inAvatar = (left) => column(left) >= 30 && column(left) <= 72;
  if (!Array.isArray(line.words) || !line.words.length) {
    if (inAvatar(line.left)) onUnsegmented?.();
    return line;
  }
  const words = line.words.filter((word) => !inAvatar(word.left));
  if (!words.length) return null;
  if (words.length === line.words.length) return line;
  const left = Math.min(...words.map((word) => Number(word.left)));
  return { ...line, words, text: words.map((word) => String(word.text || "")).join(" "), left,
    x: (left + Number(line.right)) / 2 };
}

// OCR can split “网络查找微信号：<name>” into two boxes. Only a proven
// lookup row between 更多 and the network header may end the local section.
// Read the raw lines: avatar stripping also removes the left-aligned 更多.
function lookupSectionTop(lines, header, end, popup, column, query) {
  if (!header || !popup || !query) return Infinity;
  const captions = lines.filter(line => ["更多", "功能"].includes(normalized(line.text)) && hasValidBounds(line) && isInside(line, popup)
    && column(line.left) >= 24 && column(line.left) <= 60 && line.top >= header.bottom && line.bottom < end);
  if (captions.length !== 1) return Infinity;
  const [caption] = captions;
  const local = lines.filter(line => line.top < caption.top && line.bottom > header.bottom);
  if (!local.length || local.some(line => !hasValidBounds(line) || !isInside(line, popup)
    || normalized(line.text).startsWith("查看全部") || isLocalContactSection(line.text) || isOtherSearchSection(line.text)
    || isUnsafeVisualText(line.text) || (column(line.left) <= 60 && column(Number(line.right)) <= 110 && [...normalized(line.text)].length >= 3))) {
    return Infinity;
  }
  const contentLocal = local.filter(line => column(line.left) > 60);
  if (!contentLocal.length) return Infinity;
  const tail = lines.filter(line => line !== caption && line.top < end && line.bottom > caption.top
    && !([...normalized(line.text)].length <= 2 && column(line.left) > column(popup.right) - 60))
    .sort((a, b) => a.left - b.left);
  if (!tail.length || tail.length > 2 || !tail.every(line => hasValidBounds(line) && isInside(line, popup)
    && line.top >= caption.bottom && line.bottom <= end && column(line.left) > 60)) return Infinity;
  const [label, echo] = tail;
  const gapTol = echo ? Math.max(4, (Number(echo.bottom) - Number(echo.top)) * 0.3) : 4;
  if (echo && (echo.left < label.right - gapTol || !sharesVisualRow(label, echo) || normalized(echo.text) !== query)) return Infinity;
  const lookup = normalized(label.text).replace(/^网络查找微信号[:：]?/u, "网络查找微信号");
  if (echo) return lookup === "网络查找微信号" ? Number(caption.top) : Infinity;
  return lookup === "网络查找微信号" + query ? Number(caption.top) : Infinity;
}

function uniqueNamePrefixRow(observation, identity) {
  const popup = validRectangle(observation?.popupBounds);
  const dpi = Number(observation.popupDpi);
  const expectedRaw = String(identity.expectedName || identity.query || "");
  if (!popup || !(dpi > 0) || !expectedRaw) return null;
  const hasDash = DASH_LIKE.test(expectedRaw);
  const expected = foldDisplayName(expectedRaw, hasDash);
  if ([...expected].length < 2) return null;
  const column = (left) => (Number(left) - popup.left) / (dpi / 96);
  const all = [...(observation.visualCandidates || []), ...(observation.webSearchCandidates || [])];
  const boundaryTops = all.filter((line) => normalized(line.text).includes(POPUP_NETWORK_LABEL) || isNetworkLookupText(line.text)
    || isOtherSearchSection(line.text)).map((line) => Number(line.top));
  const bottom = Math.min(Number(popup.bottom), ...boundaryTops);
  const visualStripped = (observation.visualCandidates || []).map((line) => stripAvatarFromLine(line, column)).filter(Boolean);
  const rows = distinctCandidates(visualStripped.filter((line) => hasValidBounds(line) && isInside(line, popup)
    && column(line.left) > 60 && Number(line.top) < bottom
    && wechatIdLabelValue(line) === null && !isLocalContactSection(line.text) && !isUnsafeVisualText(line.text)
    // Icon specks (the row's info icon reads as "G)") are not rows.
    && [...foldDisplayName(line.text, hasDash)].length >= 2));
  const matches = rows.filter((line) => {
    const text = foldDisplayName(line.text, hasDash);
    // Exact, or a cut-off name: at least 10 characters that begin the expected name (OCR may read trailing "…" as "一").
    const trimmed = text.endsWith("一") ? text.slice(0, -1) : text;
    return text === expected
      || ([...text].length >= 10 && expected.startsWith(text))
      || (trimmed !== text && [...trimmed].length >= 10 && expected.startsWith(trimmed));
  });
  if (matches.length !== 1) return null;
  // Without a readable "联系人" caption, a same-named group could sit under an unread
  // "群聊" caption. WeChat 4.2 lists contacts first, so the match must be the first row.
  const captionRead = all.some((line) => isLocalContactSection(line.text));
  const firstRow = [...rows].sort((a, b) => Number(a.top) - Number(b.top))[0];
  return captionRead || matches[0] === firstRow ? matches[0] : null;
}

// Field (2026-11-16..19, 9 computers, ~6,000 times): when no row could be read as the name
// (a name with emoji or symbols, a green highlight OCR cannot read), Enter was pressed and
// WeChat opened 搜一搜 for the query instead of the contact; the title check then failed and
// the person was skipped, with 搜一搜 tabs piling up. Instead, click the first row of the local
// results above the network rows, by mouse. The opened chat title is still checked exactly as
// before; when only network rows (搜一搜、搜索网络结果、网络查找) are shown, nothing is clicked.
const FIRST_ROW_RULES = new Set(["search-r015", "search-r022"]);
// Here other rows were read as well, so only a name read again exactly inside the contact section is taken.
const RECOVERED_ROW_RULES = new Set(["search-r014", "search-r019"]);
const isNetworkRowText = (value) => {
  const text = normalized(value);
  return NETWORK_SEARCH_LABELS.some((label) => text.includes(normalized(label))) || isNetworkLookupText(value) || text.includes("查找");
};
function firstLocalContactRow(observation, identity) {
  const popup = validRectangle(observation?.popupBounds);
  const dpi = Number(observation?.popupDpi);
  if (!popup || !(dpi > 0) || observation.captureSource !== "popup" || observation.ocrOk !== true) return null;
  const column = (left) => (Number(left) - popup.left) / (dpi / 96);
  const all = [...(observation.visualCandidates || []), ...(observation.webSearchCandidates || [])].filter((line) => hasValidBounds(line) && isInside(line, popup));
  // The "🔍 <query>" suggestion row opens 搜一搜 too: like the 4.2 sectioned popup, it ends the local rows.
  const queryText = normalized(identity?.query || "");
  const isQueryEcho = (value) => { const text = normalized(value); return queryText.length >= 2 && (text === queryText || text.replace(/^(?:[^\p{L}\p{N}]{1,2}|[0oq])/iu, "") === queryText); };
  // Everything from the first network row, query echo or other section (群聊、聊天记录、公众号…) down is not a contact.
  const bottom = Math.min(Number(popup.bottom), ...all.filter((line) => isNetworkRowText(line.text) || isOtherSearchSection(line.text)
    || (column(line.left) <= 70 && isQueryEcho(line.text))).map((line) => Number(line.top)));
  // The query echo is the "🔍 <query>" row, whose text starts beside the magnifier (column <= 70, as for
  // `bottom` above). A contact found by its name shows exactly the query too, but after the avatar
  // (column ~80): field 47d2578f (2026-11-24), the name line was dropped as an echo, the row's only
  // other box (2 characters at its right end) was pressed, and WeChat did not open the chat.
  const rows = all
    .filter((line) => !(column(line.left) <= 70 && isQueryEcho(line.text)))
    .map((line) => stripAvatarFromLine(line, column))
    .filter((line) => line && column(line.left) > 60 && Number(line.bottom) <= bottom
      && !isLocalContactSection(line.text) && !isUnsafeVisualText(line.text) && !isNetworkRowText(line.text)
      && wechatIdLabelValue(line) === null)
    .sort((a, b) => Number(a.top) - Number(b.top));
  // The name read again exactly inside the contact section says where to press, also beside specks (the row's info icon).
  const recovered = observation.recoveredNameRow;
  if (hasValidBounds(recovered) && isInside(recovered, popup) && recovered.bottom <= bottom) return recovered;
  if (!rows.length) return null;
  // The row is the topmost line's band, but the press goes to that row's leftmost line (the name).
  // Field 47d2578f (1.3.55, 2026-11-24, passports 06:26/06:27): a 2-character box at the row's right
  // end (x 368-383) sat 2 px above the name (x 136-240) and was taken as "the first line"; the press
  // landed in the row's empty right end, WeChat kept the dropdown open and the contact was skipped.
  // The same box is in the 01:22 passport of the 44 earlier not-opened skips on that computer.
  // Avatar noise (column 30-72, see stripAvatar) is never the name when text after the avatar exists.
  const band = rows.filter((line) => Number(line.top) < Number(rows[0].bottom) && Number(line.bottom) > Number(rows[0].top));
  const afterAvatar = band.filter((line) => column(line.left) > 72);
  const first = (afterAvatar.length ? afterAvatar : band).sort((a, b) => Number(a.left) - Number(b.left))[0];
  // The row's right end holds WeChat's gray ⓘ (contact info) button, shown on hover (user's screenshot,
  // 2026-11-24); pressing it opens the profile, not the chat. A line there is never pressed.
  if (Number(first.left) > Number(popup.right) - (Number(popup.right) - Number(popup.left)) * 0.2) return null;
  return { text: String(first.text || ""), left: Number(first.left), top: Number(first.top), right: Number(first.right), bottom: Number(first.bottom),
    x: Math.round((Number(first.left) + Number(first.right)) / 2), y: Math.round((Number(first.top) + Number(first.bottom)) / 2) };
}
// Searching by one part of the name (state_machine.cjs nameSegment): the first row is then not taken blindly.
const NAME_SEGMENT_REASON = "name_segment";
function resolveWechatSearchResultObservation(observation = {}, identity = {}) {
  let result = resolveWechatSearchResultObservationStrict(observation, identity);
  // One part of a name can list several people: a row is taken only for the whole name, or as the single row there is.
  if (identity.fallbackReason === NAME_SEGMENT_REASON && result.status === "selected"
    && !["exact_name_cell", "exact_name_contact_section_visual"].includes(result.mode)
    && !sameDisplayName(result.candidate?.text || result.candidate?.name, identity.expectedName)) {
    result = { status: "unverified", reason: "search_result_identity_unverified", rule_id: "search-r021",
      diagnostics: { ...result.diagnostics, rule_id: "search-r021", candidate_count: 0 } };
  }
  if (result.status === "selected" || !["name", "name_fallback"].includes(String(identity.queryType || ""))
    || !NAME_PREFIX_OVERRIDABLE_RULES.has(String(result.rule_id || ""))) return result;
  const row = uniqueNamePrefixRow(observation, identity);
  return row ? { status: "selected", mode: "name_prefix_visual", candidate: row,
    diagnostics: { ...(result.diagnostics || {}), prior_rule_id: result.rule_id } } : result;
}
// The driver's last resort for a name search whose rows could not be read (the place where Enter used to be).
function firstLocalRowFallback(observation, identity, resolution, fallbackReason = "") {
  if (resolution?.status === "selected" || ["wechat_id_unverified", NAME_SEGMENT_REASON].includes(fallbackReason) || !["name", "name_fallback"].includes(String(identity.queryType || ""))
    || !(FIRST_ROW_RULES.has(String(resolution?.rule_id || ""))
      || (hasValidBounds(observation?.recoveredNameRow) && RECOVERED_ROW_RULES.has(String(resolution?.rule_id || ""))))) return null;
  const first = firstLocalContactRow(observation, identity);
  return first ? { status: "selected", mode: "name_first_local_row", candidate: first, diagnostics: { ...(resolution.diagnostics || {}), prior_rule_id: resolution.rule_id } } : null;
}

function resolveWechatSearchResultObservationStrict(observation = {}, identity = {}) {
  const reject = (rule_id, reason = "search_result_identity_unverified") => ({
    status: reason === "exact_search_result_not_found" ? "not_found" : "unverified", reason, rule_id,
    diagnostics: { rule_id, candidate_count: 0,
      visual_candidate_count: (observation.visualCandidates || []).length, ocr_ok: observation.ocrOk === true }
  });
  const superstringVeto = (obs, result) => {
    if (result.status !== "selected" || identity.queryType !== "wechat_id") return result;
    const query = foldedWechatId(identity.query);
    const longerId = (obs.visualCandidates || []).some((line) => {
      const match = normalized(line.text).match(/^微信号[:：]?(.+)$/u);
      return match && foldedWechatId(match[1]).includes(query) && foldedWechatId(match[1]).length > query.length;
    });
    return longerId ? reject("search-r020") : result;
  };
  // WeChat 4's own row for this person comes first, on either popup layout.
  const cell = exactNameCell(observation, String(identity.expectedName ?? "").trim());
  if (cell) {
    return superstringVeto(observation, { status: "selected", mode: "exact_name_cell",
      candidate: cell, diagnostics: { rule_id: "search-cell", candidate_count: 1, cell_candidate_count: observation.cellCandidates.length,
        capture_source: observation.captureSource === "popup" ? "popup" : "formula_crop" } });
  }
  const popup = validRectangle(observation.popupBounds);
  const dpi = Number(observation.popupDpi);
  const searchColumns = [];
  let avatarUnsegmentedLineCount = 0;
  const withEvidence = (decision) => ({ ...decision, diagnostics: { ...decision.diagnostics,
    capture_source: observation.captureSource === "popup" ? "popup" : "formula_crop",
    popup_bounds: popup, popup_dpi: popup && Number.isFinite(dpi) && dpi > 0 ? dpi : null,
    popup_candidate_count: Number.isFinite(observation.popupCandidateCount) ? observation.popupCandidateCount : 0,
    search_columns: searchColumns.filter(Number.isFinite), avatar_unsegmented_line_count: avatarUnsegmentedLineCount } });
  if (!popup || !Number.isFinite(dpi) || !(dpi > 0)) {
    const result = superstringVeto(observation, resolveBaselineObservation(observation, identity));
    return observation.captureSource || Number.isFinite(observation.popupCandidateCount) ? withEvidence(result) : result;
  }

  const column = (left) => (Number(left) - popup.left) / (dpi / 96);
  const all = [...(observation.visualCandidates || []), ...(observation.webSearchCandidates || [])];
  const visual = [];
  const web = [];
  for (const line of all) {
    // The row's info icon (ⓘ, read as "G)") at the right edge opens the profile: it is never a row of its own.
    if ([...normalized(line.text)].length <= 2 && column(line.left) > column(popup.right) - 60) continue;
    const words = Array.isArray(line.words) ? line.words : [];
    // Join first, then normalize: a Traditional label only folds as a whole phrase.
    const wordIndex = words.findIndex((_, index) => normalized(words.slice(index, index + 6)
      .map((word) => String(word.text ?? "")).join("")) === POPUP_NETWORK_LABEL);
    if (wordIndex >= 0) searchColumns.push(column(words[wordIndex].left));
    const text = normalized(line.text);
    if (text.endsWith(POPUP_NETWORK_LABEL)) {
      if ([...text.slice(0, -POPUP_NETWORK_LABEL.length)].length <= 4
        && wordIndex >= 0 && Math.abs(column(words[wordIndex].left) - 62) <= 8) {
        web.push({ ...line, text: POPUP_NETWORK_LABEL, left: words[wordIndex].left });
      } else web.push({ ...line, text: "untrusted_network_boundary" });
    } else {
      const cleaned = stripAvatarFromLine(line, column, () => { avatarUnsegmentedLineCount += 1; });
      if (cleaned) visual.push(cleaned);
    }
  }
  const classified = { ...observation, visualCandidates: visual, webSearchCandidates: web,
    webSearchTop: web.length ? Math.min(...web.map((line) => Number(line.top))) : null };
  if (web.some((line) => line.text === "untrusted_network_boundary")) return withEvidence(reject("search-r011"));
  if (!web.length && observation.captureSource === "popup") {
    // No network boundary at all: the WeChat 4.2 popup layout.
    return withEvidence(superstringVeto(classified, resolveSectionedPopup(visual, popup, identity, column, all)));
  }
  // For one part of a name only partialNameContactRow decides: the general rules take the nearest matching row.
  let result = identity.fallbackReason === NAME_SEGMENT_REASON ? reject("search-r021") : resolveBaselineObservation(classified, identity);

  const headers = visual.filter((line) => isLocalContactSection(line.text) && column(line.left) >= 30 && column(line.left) <= 56);
  if (!headers.length) {
    // Customer computer, WeChat 4.2.0.8 (2026-11-04, 1.2.51): the popup did end
    // with "搜索网络结果", but OCR read no caption, so every WeChat-ID hit was
    // turned into search-r015. Apply the same caption-less rule as the 4.2 popup
    // without that row: the section above the network row, exactly one exact ID.
    if (identity.queryType === "wechat_id" && web.length) {
      const bounded = { ...popup, bottom: Math.min(Number(popup.bottom), Number(classified.webSearchTop ?? popup.bottom)) };
      return withEvidence(superstringVeto(classified, resolveSectionedPopup(visual, bounded, identity, column, all)));
    }
    if (result.status === "selected" || (web.length && ["search-r014", "search-r019"].includes(result.rule_id))) {
      return withEvidence(reject("search-r015", "exact_search_result_not_found"));
    }
    return withEvidence(result);
  }
  // "更多" (网络查找微信号：…) and "功能" end the contact section. Field 2026-12-22, two computers: the only contact showed
  // exactly the searched ID, yet the lookup row below 更多 made the search stop as search-r019/r024.
  if (identity.queryType === "wechat_id") {
    const contactHeader = [...headers].sort((a, b) => a.top - b.top)[0];
    const nextTops = all.filter((line) => ["更多", "功能"].includes(normalized(line.text)) && column(line.left) >= 30 && column(line.left) <= 56
      && Number(line.top) >= Number(contactHeader.bottom)).map((line) => Number(line.top));
    if (nextTops.length) {
      const section = superstringVeto(classified, resolveSectionedPopup(visual, { ...popup, bottom: Math.min(Number(popup.bottom), ...nextTops) }, identity, column, all));
      if (section.status === "selected") return withEvidence(section);
    }
  }
  const firstHeader = [...headers].sort((a, b) => a.top - b.top)[0];
  const firstOtherSectionOrWebEnd = Math.min(classified.webSearchTop ?? Infinity, ...visual.filter(line => isOtherSearchSection(line.text)
    && Number(line.top) >= Number(firstHeader.bottom)).map(line => Number(line.top)), Number(popup.bottom));
  let lookupTop = Infinity;
  if (observation.captureSource === "popup" && observation.ocrOk === true
    && !observation.uiaCandidates?.length && !observation.cellCandidates?.length) {
    lookupTop = lookupSectionTop(all, firstHeader, firstOtherSectionOrWebEnd, popup, column, normalized(identity.query));
  }
  // Name searches often show only the remark, without a gray WeChat-ID line.
  // Prove an exact, unique row inside the actual Contacts section, rather than
  // treating the matching name as an untrusted echo from web/chat history.
  if (["name", "name_fallback"].includes(identity.queryType)
    && (result.status === "selected" || ["search-r008", "search-r014", "search-r015", "search-r019"].includes(result.rule_id))
    && normalized(identity.query).length >= 2
    && normalized(identity.query) === normalized(identity.expectedName)
    && web.length === 1 && web[0].text === POPUP_NETWORK_LABEL) {
    const end = Math.min(Number(web[0].top), ...visual.filter(line => isOtherSearchSection(line.text)
      && Number(line.top) >= Number(firstHeader.bottom)).map(line => Number(line.top)));
    const sectionRows = visual.filter(line => hasValidBounds(line) && isInside(line, popup)
      && Number(line.top) >= Number(firstHeader.bottom) && Number(line.bottom) <= Math.min(end, lookupTop)
      && column(line.left) > 60);
    const rows = distinctCandidates(Number.isFinite(lookupTop)
      ? sectionRows.filter(line => exactDisplayName(line.text, identity.expectedName))
      : sectionRows.filter(line => sameDisplayName(line.text, identity.expectedName)));
    if (rows.length === 1) result = { status: "selected", mode: "exact_name_contact_section_visual", candidate: rows[0] };
    else return withEvidence(reject(rows.length ? "search-r021" : "search-r015",
      rows.length ? "search_result_identity_unverified" : "exact_search_result_not_found"));
  }
  if (result.status !== "selected" && ["name", "name_fallback"].includes(identity.queryType) && web.length === 1 && web[0].text === POPUP_NETWORK_LABEL) {
    const row = partialNameContactRow(visual, headers, Math.min(Number(web[0].top), lookupTop), popup, column, identity);
    if (row) return withEvidence({ status: "selected", mode: "exact_name_contact_section_visual", candidate: row });
  }
  if (result.status !== "selected") return withEvidence(result);
  const candidate = result.candidate;
  const header = headers.filter((line) => Number(line.bottom) <= Number(candidate.top) + 2)
    .sort((left, right) => Number(right.top) - Number(left.top))[0];
  if (!header) return withEvidence(reject("search-r022"));
  if (visual.some((line) => isOtherSearchSection(line.text)
    && Number(line.top) >= Number(header.bottom) - 2 && Number(line.bottom) <= Number(candidate.top) + 2)) {
    return withEvidence(reject("search-r023"));
  }
  const sectionEnd = Math.min(lookupTop, classified.webSearchTop ?? Infinity,
    ...visual.filter((line) => isOtherSearchSection(line.text) && Number(line.top) >= Number(header.bottom) - 2)
      .map((line) => Number(line.top)));
  if ([...visual, ...mergeVisualLines(visual.filter((line) => column(line.left) > 60))].some((line) => isUnsafeVisualText(line.text)
    && Number(line.top) >= Number(header.bottom) - 2 && Number(line.bottom) <= sectionEnd)) {
    return withEvidence(reject("search-r024"));
  }
  return withEvidence(superstringVeto(classified, result));
}

// The query is only a part of the name (emoji left out, or one segment of it): the contact section must hold
// exactly one row with the full name, or be one single row that shows the searched part. The opened chat
// title is still checked against the full name.
function partialNameContactRow(visual, headers, webTop, popup, column, identity) {
  const query = normalized(identity.query), expected = normalized(identity.expectedName);
  if ([...query].length < 2 || query === expected || !expected.includes(query)) return null;
  const header = [...headers].sort((a, b) => a.top - b.top)[0];
  const end = Math.min(webTop, ...visual.filter((line) => Number(line.top) >= Number(header.bottom)
    && (isOtherSearchSection(line.text) || ["更多", "功能"].includes(normalized(line.text)))).map((line) => Number(line.top)));
  const rows = visual.filter((line) => hasValidBounds(line) && isInside(line, popup) && Number(line.top) >= Number(header.bottom)
    && Number(line.bottom) <= end && column(line.left) > 60 && column(line.left) < column(popup.right) - 60 && !isLocalContactSection(line.text));
  if (rows.some((line) => isUnsafeVisualText(line.text) || isNetworkLookupText(line.text))) return null;
  const named = rows.filter((line) => sameDisplayName(line.text, identity.expectedName));
  if (named.length) return named.length === 1 ? named[0] : null;
  // One row is one avatar: about 70 px from its caption to the next section.
  const oneRow = column(popup.left + end - Number(header.bottom)) <= 100;
  const shown = rows.filter((line) => wechatIdLabelValue(line) === null);
  return oneRow && shown.length === 1 && normalized(shown[0].text).includes(query) ? shown[0] : null;
}

// WeChat 4.2 (field 2026-11-03 on 4.2.0.8, reproduced on 4.2.0.12): the search
// popup no longer ends with a "搜索网络结果" row, so the network boundary that
// 4.1 relied on never appears. Local results are bounded by their own section
// instead: rows under a contact header (最常使用/联系人/好友) and above the next
// section (群聊/聊天记录/...) or the popup bottom. Exactly one row there must
// carry the searched WeChat ID, or the expected name for a name search. The
// opened chat title is still verified after the click.
function exactDisplayName(text, expected) {
  const hasDash = DASH_LIKE.test(String(expected || ""));
  const left = foldDisplayName(text, hasDash);
  const right = foldDisplayName(expected, hasDash);
  return Boolean(left && right && left === right);
}

function sameDisplayName(text, expected) {
  const hasDash = DASH_LIKE.test(String(expected || ""));
  const left = foldDisplayName(text, hasDash);
  const right = foldDisplayName(expected, hasDash);
  if (!left || !right) return false;
  if (left === right) return true;
  // Digits and Latin letters must always match identically (never confuse phones or suffixes).
  if (left.replace(/\p{Script=Han}/gu, "") !== right.replace(/\p{Script=Han}/gu, "")) return false;
  // Windows OCR misreads about one character in short Chinese names; allow it
  // only for names of three or more characters with equal length.
  if (right.length >= 3 && left.length === right.length) {
    let differences = 0;
    for (let index = 0; index < right.length; index += 1) if (left[index] !== right[index]) differences += 1;
    return differences <= 1;
  }
  // Single Han radical split (e.g. 斌 -> 文武, 陈 -> 阝东): 1 Han character replaced by 2 characters in place.
  if (right.length >= 6 && left.length === right.length + 1) {
    let pre = 0;
    while (pre < right.length && left[pre] === right[pre]) pre += 1;
    let suf = 0;
    while (suf < right.length - pre && left[left.length - 1 - suf] === right[right.length - 1 - suf]) suf += 1;
    return pre + suf === right.length - 1 && /\p{Script=Han}/u.test(right[pre]);
  }
  return false;
}

// An OCR reading of a listed WeChat ID close enough to the query to be the same ID:
// at least 6 characters (WeChat's minimum), no cut mark, the same length or one longer
// (never shorter: a dropped ellipsis), and one edit (two for IDs of 10+ characters)
// after the usual i/l/1 and o/0 folding; never a longer ID that contains the query.
function nearWechatId(value, query) {
  // Any run of dots/ellipsis-like marks may be a cut ID whose hidden tail differs.
  if (value === null || value === undefined || /[…⋯]|[.。·・]{2,}/u.test(String(value))) return null;
  const seen = foldedWechatId(value), wanted = foldedWechatId(query);
  // A shorter reading may be a cut ID whose ellipsis OCR dropped: never near.
  if (wanted.length < 6 || seen.length < wanted.length || seen.length - wanted.length > 1) return null;
  // A longer ID containing the query is another account WeChat matched by substring.
  if (seen.length > wanted.length && seen.includes(wanted)) return null;
  const distance = editDistance(seen, wanted);
  return distance >= 1 && distance <= (wanted.length >= 10 ? 2 : 1) ? { distance } : null;
}

function resolveSectionedPopup(visual, popup, identity, column, rawLines = visual) {
  const reject = (rule_id, reason = "search_result_identity_unverified") => ({
    status: reason === "exact_search_result_not_found" ? "not_found" : "unverified", reason, rule_id,
    diagnostics: { rule_id, candidate_count: 0, visual_candidate_count: visual.length, ocr_ok: true, popup_layout: "sectioned" }
  });
  const headers = visual.filter((line) => isLocalContactSection(line.text) && column(line.left) >= 24 && column(line.left) <= 60)
    .sort((left, right) => Number(left.top) - Number(right.top));
  // Customer computer, WeChat 4.2.0.8 at 100% (2026-11-04, 1.2.49): OCR read no
  // light-gray caption at all, so every contact stopped as search-r022. 4.2 lists
  // contacts first, so for a WeChat-ID search without a readable caption the
  // contact section runs from the popup top down to the first other caption
  // (群聊/聊天记录...) or the first group-member line ("包含：…微信号…"). The
  // exact, unique WeChat-ID rule below is unchanged.
  if (!headers.length && identity.queryType !== "wechat_id") return reject("search-r022");
  const header = headers[0] || null;
  const sectionTop = header ? Number(header.bottom) - 2 : Number(popup.top);
  // WeChat 4.2 ends the popup with a "🔍 <query>" suggestion row in the caption
  // column. When OCR misreads the "搜索网络结果" row above it (customer 4.2,
  // 2026-11-07: one contact listed with the exact ID, yet stopped as search-r022),
  // that echo row was taken for an unknown caption. It is the bottom boundary of
  // the local results, never a caption.
  const queryText = normalized(identity.query);
  const isQueryEcho = (text) => text === queryText || text.replace(/^(?:[^\p{L}\p{N}]{1,2}|[0o])/u, "") === queryText;
  const echoTops = rawLines.filter((line) => column(line.left) <= 70 && queryText.length >= 2
    && isQueryEcho(normalized(line.text)) && Number(line.top) >= sectionTop).map((line) => Number(line.top));
  const baseSectionEnd = Math.min(Number(popup.bottom), ...echoTops,
    ...visual.filter((line) => Number(line.top) >= sectionTop && (isOtherSearchSection(line.text)
      || (!header && (isUnsafeVisualText(line.text) || isNetworkLookupText(line.text)))))
      .map((line) => Number(line.top)));
  const sectionEnd = header
    ? Math.min(baseSectionEnd, lookupSectionTop(rawLines, header, baseSectionEnd, popup, column, queryText))
    : baseSectionEnd;
  // "No caption" means the caption column is empty, as on the customer computer.
  // Unrecognized text there (e.g. a misread "群聊龘") could be another section's
  // caption: do not guess. One or two characters are avatar OCR fragments.
  // Avatar text (e.g. a "玺联惠" logo avatar) sits beside a row's name or ID line;
  // a caption has nothing to its right on the same line.
  const besideRow = (line) => rawLines.some((other) => other !== line && column(other.left) > 60
    && Math.min(Number(line.bottom), Number(other.bottom)) - Math.max(Number(line.top), Number(other.top)) > 0);
  // A caption is a short label inside the caption column. Customer 4.2.0.8
  // (2026-11-04, 1.2.52): OCR joined avatar specks with "微信号：Zsc…" into one
  // line starting in that column; it runs far right, so it is the contact row.
  if (!header && rawLines.some((line) => column(line.left) >= 24 && column(line.left) <= 60
    && column(Number(line.right)) <= 110
    && Number(line.top) < sectionEnd && !isLocalContactSection(line.text) && !isOtherSearchSection(line.text)
    && [...normalized(line.text)].length >= 3 && !besideRow(line))) return reject("search-r022");
  const rows = mergeVisualLines(visual.filter((line) => line !== header
    && !isLocalContactSection(line.text)
    && column(line.left) > 60
    && Number(line.top) >= sectionTop
    && Number(line.bottom) <= sectionEnd + 2));
  if (rows.some((line) => isUnsafeVisualText(line.text) || isNetworkLookupText(line.text))) return reject("search-r024");
  const idRows = rows.filter((line) => wechatIdLabelValue(line) !== null);
  if (identity.queryType === "wechat_id") {
    const query = foldedWechatId(identity.query);
    const exact = idRows.filter((line) => foldedWechatId(wechatIdLabelValue(line)) === query);
    if (idRows.length > 1) return reject("search-r007");
    if (exact.length === 1) return { status: "selected", mode: "sectioned_wechat_id_visual", candidate: exact[0],
      ...(header ? {} : { diagnostics: { popup_layout: "sectioned", section_caption: "unread" } }) };
    // 13 customer PCs, 1.3.13 (2026-11-15): WeChat listed exactly one contact by the
    // searched ID in 20 of 34 captured searches, yet OCR read its ID a character or two
    // off, so the contact fell back to the far weaker name search. The single listed ID
    // is opened, but only as a name-verified result: it is not an exact-ID mode, so the
    // chat title must still match the customer's remark/nickname before anything is sent.
    const near = nearWechatId(idRows.length === 1 ? wechatIdLabelValue(idRows[0]) : null, identity.query);
    if (near) return { status: "selected", mode: "sectioned_wechat_id_near", candidate: idRows[0],
      diagnostics: { popup_layout: "sectioned", id_query_distance: near.distance, ...(header ? {} : { section_caption: "unread" }) } };
    return reject("search-r015", "exact_search_result_not_found");
  }
  const names = rows.filter((line) => wechatIdLabelValue(line) === null
    && (sameDisplayName(line.text, identity.expectedName) || sameDisplayName(line.text, identity.query)));
  if (names.length === 1) return { status: "selected", mode: "sectioned_name_visual", candidate: names[0] };
  return reject(names.length ? "search-r021" : "search-r015",
    names.length ? "search_result_identity_unverified" : "exact_search_result_not_found");
}

function isVerifiedWechatSearchResultMode(mode) {
  // uia_exact_name_unique (2026-12-02): the only row bearing this name, read from WeChat's UI Automation tree, opened
  // and its title read the same way (wechat_window_driver.cjs openWechatSearchResultByUia).
  return ["uia_exact_name_unique", "unique_local_uia", "identity_matched_uia", "exact_wechat_id_visual", "unique_local_visual", "exact_wechat_id_local_visual", "unique_local_surface_visual", "unique_local_wechat_id_uia", "unique_local_wechat_id_visual", "exact_name_contact_section_visual", "sectioned_wechat_id_visual", "sectioned_name_visual"].includes(mode);
}

module.exports = { NAME_SEGMENT_REASON, firstLocalContactRow, firstLocalRowFallback, NETWORK_SEARCH_LABELS, isNetworkSearchLabel, isVerifiedWechatSearchResultMode, resolveWechatSearchResultObservation, searchObservationEvidence };
