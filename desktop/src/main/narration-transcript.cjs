const { pinyin } = require('pinyin-pro');
const normalize = text => Array.from(String(text || '')).filter(char => /[\p{L}\p{N}]/u.test(char)).map(char => char.toLowerCase()).join('');

function integerKey(text) {
  if (/^\d+$/u.test(text)) return `number:${BigInt(text)}`;
  // ASR writes 一万 as 1万 and 三千 as 3千: digits times one magnitude unit.
  const mixed = text.match(/^(\d+)([千万亿])$/u);
  if (mixed) return `number:${BigInt(mixed[1]) * BigInt({ 千: 1000, 万: 10000, 亿: 100000000 }[mixed[2]])}`;
  const digits = '零一二三四五六七八九', units = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };
  text = text.replace(/〇/gu, '零').replace(/两/gu, '二');
  if (!/[十百千万亿]/u.test(text)) return `number:${BigInt(Array.from(text, c => digits.indexOf(c)).join(''))}`;
  if (/[一二三四五六七八九]{2}/u.test(text)) return `literal:${text}`;
  let total = 0, section = 0, digit = 0, previousUnit = Infinity;
  for (const char of text) {
    if (digits.includes(char)) { digit = digits.indexOf(char); continue; }
    const unit = units[char];
    if (unit >= 10000) {
      total = unit === 100000000 ? (total + section + digit) * unit : total + (section + digit) * unit;
      section = digit = 0; previousUnit = Infinity;
    }
    else {
      if (unit >= previousUnit) return `literal:${text}`;
      section += (digit || 1) * unit; digit = 0; previousUnit = unit;
    }
  }
  const value = total + section + digit;
  return Number.isSafeInteger(value) ? `number:${value}` : `literal:${text}`;
}

function chineseDigits(text) {
  const digits = '零一二三四五六七八九';
  return Array.from(text.replace(/〇/gu, '零').replace(/两/gu, '二'), (c) => (/\d/u.test(c) ? c : String(digits.indexOf(c)))).join('');
}

function percentKey(text) {
  const arabic = text.match(/^(\d+)(?:\.(\d+))?[%％]$/u);
  if (arabic) {
    const intPart = String(BigInt(arabic[1]));
    const fracPart = arabic[2] ? arabic[2].replace(/0+$/u, '') : '';
    return `percent:${fracPart ? `${intPart}.${fracPart}` : intPart}`;
  }
  const cn = text.match(/^百分之([零〇一二两三四五六七八九十百千万亿\d]+)(?:[点.]([零〇一二两三四五六七八九\d]+))?$/u);
  if (cn) {
    const intKey = integerKey(cn[1]);
    if (!intKey.startsWith('number:')) return `literal:${text}`;
    const intPart = intKey.slice(7);
    const fracPart = cn[2] ? chineseDigits(cn[2]).replace(/0+$/u, '') : '';
    return `percent:${fracPart ? `${intPart}.${fracPart}` : intPart}`;
  }
  return `literal:${text}`;
}

// Keep numbers as indivisible values. ASR may render 十五 as 15, 三到四 as
// 3~4 or 3-4, 三点五 as 3.5, or 百分之三十 as 30%, but 15 must never match 50.
// Model identifiers retain their digit values.
const TOKEN_PATTERN = /\d+(?:\.\d+)?[%％]|百分之[零〇一二两三四五六七八九十百千万亿\d]+(?:[点.][零〇一二两三四五六七八九\d]+)?|\d+[千万亿](?![零〇一二两三四五六七八九十百千万亿\d])|[零〇一二两三四五六七八九十百千万亿]+|\d+|(?<=\d)\.(?=\d)|(?<=[零〇一二两三四五六七八九十百千万亿\d])[-—–－](?=[零〇一二两三四五六七八九十百千万亿\d])|\p{L}|[~～]/gu;
function spokenTokens(text) {
  const source = String(text || '');
  const tokens = Array.from(source.matchAll(TOKEN_PATTERN), match => ({ text: match[0], at: match.index }));
  for (const [index, token] of tokens.entries()) {
    if (/[%％]$/u.test(token.text) || token.text.startsWith('百分之')) token.key = percentKey(token.text);
    else if (token.text === '.') token.key = '点';
    else token.key = /^[零〇一二两三四五六七八九十百千万亿\d]+$/u.test(token.text) ? integerKey(token.text) : token.text.toLowerCase();
    if (/^number:/u.test(token.key) && /[A-Za-z]/u.test(source.slice(Math.max(0, token.at - 1), token.at) + source.slice(token.at + token.text.length, token.at + token.text.length + 1))) token.key = `identifier:${token.text}`;
    if (/^[~～\-—–－至]$/u.test(token.text) && /^number:/u.test(tokens[index - 1]?.key || '') && /^[零〇一二两三四五六七八九十百千万亿\d]+$/u.test(tokens[index + 1]?.text || '')) token.key = '到';
  }
  return tokens;
}

const pinyinCache = new Map();
function hanPinyins(char, toneType) {
  const cacheKey = `${toneType}:${char}`;
  let cached = pinyinCache.get(cacheKey);
  if (!cached) {
    cached = new Set(pinyin(char, { toneType, multiple: true, type: 'array' }));
    pinyinCache.set(cacheKey, cached);
  }
  return cached;
}
function sharesPinyin(a, b, toneType) {
  if (!/^\p{Script=Han}$/u.test(a) || !/^\p{Script=Han}$/u.test(b)) return false;
  const pa = hanPinyins(a, toneType), pb = hanPinyins(b, toneType);
  for (const p of pa) if (pb.has(p)) return true;
  return false;
}
const homophone = (a, b) => sharesPinyin(a, b, 'num');
const tonelessHomophone = (a, b) => sharesPinyin(a, b, 'none');
const isNumericKind = token => /^(number|identifier|percent):/u.test(token?.key || '');
const isStrictNumeric = token => /^(identifier|percent):/u.test(token?.key || '')
  || (/^number:/u.test(token?.key || '') && (/\d/u.test(token.text) || token.text.length >= 2));
const sameSpoken = (a, b) => a.key === b.key
  || (!isNumericKind(a) && !isNumericKind(b) && homophone(a.text, b.text));

const isNumber = token => /^number:/u.test(token?.key || '');
const LONG_SCRIPT_MIN_TOKENS = 80;
const MAX_LONG_EDIT_RATIO = 0.05;
const MAX_CONSECUTIVE_GAP = 8;

// TTS reads a date list such as 11月20、21、22 as 11月20日、21、22. Only a
// spoken 日/号 after a day number in a "<number>月<day>" list may be skipped
// (not 3个月20号 or 每月20号); the numbers themselves must still match.
function spokenDateSuffix(tokens, index) {
  if (!/^[日号號]$/u.test(tokens[index]?.text || '') || !isNumber(tokens[index - 1])) return false;
  for (let back = index - 2; back >= 0; back -= 1) {
    if (tokens[back].text === '月') return isNumber(tokens[back - 1]);
    if (!isNumber(tokens[back]) && !/^[日号號]$/u.test(tokens[back].text)) return false;
  }
  return false;
}

// Banded edit-distance alignment for long scripts (>= 80 tokens): tolerates
// realistic ASR drift (tone drift, minor filler words, short English tokens,
// small bounded edits <= 5%) while still rejecting wrong numbers or truncation.
function alignTokensFuzzy(expected, recognized) {
  const n = expected.length, m = recognized.length;
  if (n < LONG_SCRIPT_MIN_TOKENS || !m) return null;
  const maxEdits = Math.max(1, Math.floor(n * MAX_LONG_EDIT_RATIO));
  if (Math.abs(n - m) > maxEdits) return null;
  const band = maxEdits + 4, width = band * 2 + 1, INF = maxEdits + 1;
  const dp = new Uint16Array((n + 1) * width);
  dp.fill(INF);
  const idx = (i, j) => { const d = j - i + band; return d >= 0 && d < width ? i * width + d : -1; };
  dp[idx(0, 0)] = 0;
  for (let i = 0; i <= n; i += 1) {
    const jMin = Math.max(0, i - band), jMax = Math.min(m, i + band);
    for (let j = jMin; j <= jMax; j += 1) {
      if (i === 0 && j === 0) continue;
      let best = INF;
      if (i > 0 && j > 0) {
        const prev = dp[idx(i - 1, j - 1)];
        if (prev < best) {
          const e = expected[i - 1], r = recognized[j - 1];
          if (sameSpoken(e, r)) best = Math.min(best, prev);
          else if (!isStrictNumeric(e) && !isStrictNumeric(r) && !(isNumericKind(e) && isNumericKind(r))) best = Math.min(best, prev + 1);
        }
      }
      if (j > 0 && !isStrictNumeric(recognized[j - 1])) {
        const left = idx(i, j - 1);
        if (left >= 0 && dp[left] < best) {
          const cost = spokenDateSuffix(recognized, j - 1) ? 0 : 1;
          best = Math.min(best, dp[left] + cost);
        }
      }
      if (i > 0 && !isStrictNumeric(expected[i - 1])) {
        const up = idx(i - 1, j);
        if (up >= 0 && dp[up] + 1 < best) best = Math.min(best, dp[up] + 1);
      }
      dp[idx(i, j)] = best;
    }
  }
  const totalEdits = dp[idx(n, m)];
  if (totalEdits > maxEdits) return null;
  const ops = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const cur = dp[idx(i, j)];
    if (i > 0 && j > 0) {
      const prev = dp[idx(i - 1, j - 1)];
      const e = expected[i - 1], r = recognized[j - 1];
      const subCost = sameSpoken(e, r) ? 0 : (isStrictNumeric(e) || isStrictNumeric(r) || (isNumericKind(e) && isNumericKind(r))) ? INF : 1;
      if (prev + subCost === cur) { ops.push({ op: subCost === 0 ? 'match' : 'sub', i: i - 1, j: j - 1 }); i -= 1; j -= 1; continue; }
    }
    if (j > 0 && !isStrictNumeric(recognized[j - 1])) {
      const left = idx(i, j - 1);
      const insCost = spokenDateSuffix(recognized, j - 1) ? 0 : 1;
      if (left >= 0 && dp[left] + insCost === cur) { ops.push({ op: insCost === 0 ? 'suffix' : 'ins', j: j - 1 }); j -= 1; continue; }
    }
    ops.push({ op: 'del', i: i - 1 }); i -= 1;
  }
  ops.reverse();
  let runDel = 0, runIns = 0;
  for (const step of ops) {
    runDel = step.op === 'del' ? runDel + 1 : 0;
    runIns = step.op === 'ins' ? runIns + 1 : 0;
    if (runDel > MAX_CONSECUTIVE_GAP || runIns > MAX_CONSECUTIVE_GAP) return null;
  }
  const targets = Array.from({ length: m }, () => []);
  const leading = [];
  let lastMatchedJ = -1;
  for (const step of ops) {
    if (step.op === 'match' || step.op === 'sub') {
      if (leading.length) { targets[step.j].push(...leading); leading.length = 0; }
      targets[step.j].push(step.i);
      lastMatchedJ = step.j;
    } else if (step.op === 'del') {
      if (lastMatchedJ >= 0) targets[lastMatchedJ].push(step.i);
      else leading.push(step.i);
    }
  }
  if (leading.length) return null;
  const spokenDateSuffixes = ops.filter(step => step.op === 'suffix').length;
  return { targets, editDistance: totalEdits, spokenDateSuffixes };
}

// Maps each recognized token to its script token, or -1 for a skipped date
// suffix. On failure, reports where the two first diverge.
function alignTokens(expected, recognized) {
  const map = [];
  let i = 0;
  for (let j = 0; j < recognized.length; j += 1) {
    const suffix = spokenDateSuffix(recognized, j);
    // 11月20日活 vs script 11月20，日活: the spoken 日 is the suffix when the
    // next heard token, not this one, continues the script.
    const skipFirst = suffix && recognized[j + 1] && i < expected.length && sameSpoken(expected[i], recognized[j + 1])
      && !(expected[i + 1] && sameSpoken(expected[i + 1], recognized[j + 1]));
    if (!skipFirst && i < expected.length && sameSpoken(expected[i], recognized[j])) { map.push(i); i += 1; }
    else if (suffix) map.push(-1);
    else return { expectedAt: i, recognizedAt: j };
  }
  return i === expected.length ? { map } : { expectedAt: i, recognizedAt: recognized.length };
}

// Utterances are joined with a line break so digits at the end of one
// sentence never merge with digits starting the next.
function tokenize(utterances, script) {
  const heard = utterances.map(item => item?.text || '').join('\n');
  return { heard, expected: spokenTokens(script), recognized: spokenTokens(heard) };
}

// A short excerpt starting just before the first difference, cut on code points.
const around = (text, tokens, index) => {
  const at = index < tokens.length ? tokens[index].at : text.length;
  const before = Array.from(text.slice(0, at)).slice(-4).join(''), after = Array.from(text.slice(at)).slice(0, 10).join('');
  return (before + after).replace(/\s+/gu, '');
};

// Says where the voice and the script first differ, for a fixable error message.
function describeNarrationMismatch(utterances, script) {
  if (!Array.isArray(utterances)) return null;
  const { heard, expected, recognized } = tokenize(utterances, script);
  if (!expected.length) return null;
  const aligned = alignTokens(expected, recognized);
  if (aligned.map || alignTokensFuzzy(expected, recognized)) return null;
  return { expected: around(String(script || ''), expected, aligned.expectedAt), heard: around(heard, recognized, aligned.recognizedAt) };
}

// Frozen TTS may differ in ASR spelling and equivalent integer notation.
// Preserve measured boundaries; never infer missing words or change values/IDs.
// A skipped date suffix keeps its timing but is removed from the text, because
// packaging requires the aligned text to equal the confirmed script exactly.
function reconcileNarrationSpelling(utterances, script) {
  if (!Array.isArray(utterances)) return null;
  const { expected, recognized } = tokenize(utterances, script);
  if (!expected.length) return null;
  const strict = alignTokens(expected, recognized);
  const fuzzy = strict.map ? null : alignTokensFuzzy(expected, recognized);
  if (!strict.map && !fuzzy) return null;
  const targets = strict.map ? strict.map.map(target => (target < 0 ? [] : [target])) : fuzzy.targets;
  const editDistance = fuzzy ? fuzzy.editDistance : 0;
  const corrected = (text, start) => {
    let cursor = 0, output = '';
    for (const [index, token] of spokenTokens(text).entries()) {
      const mapped = targets[start + index] || [];
      const replacement = mapped.length === 0 ? ''
        : mapped.length === 1 && token.text.toLowerCase() === expected[mapped[0]].text.toLowerCase() ? token.text
          : mapped.map(ei => expected[ei].text).join('');
      output += text.slice(cursor, token.at) + replacement;
      cursor = token.at + token.text.length;
    }
    return output + text.slice(cursor);
  };
  let cursor = 0;
  const alignedUtterances = utterances.map(item => {
    const start = cursor; cursor += spokenTokens(item.text).length;
    let wordCursor = start;
    const words = Array.isArray(item.words) && JSON.stringify(item.words.flatMap(word => spokenTokens(word.text).map(t => t.key))) === JSON.stringify(spokenTokens(item.text).map(t => t.key))
      ? item.words.filter(word => spokenTokens(word.text).length).map(word => {
        const text = corrected(word.text, wordCursor); wordCursor += spokenTokens(word.text).length;
        return { ...word, text };
      }).filter(word => normalize(word.text)) : undefined;
    const sentence = { ...item }; delete sentence.words;
    return { ...sentence, text: corrected(item.text, start), ...(words ? { words } : {}) };
  });
  const pairs = targets.flatMap((mapped, index) => mapped.length === 1 ? [[expected[mapped[0]], recognized[index]]] : []);
  return { alignedUtterances, matchedCharacters: expected.length, editDistance,
    phoneticCorrections: pairs.filter(([token, heard]) => token.key !== heard.key && (homophone(token.text, heard.text) || tonelessHomophone(token.text, heard.text))).length,
    notationCorrections: pairs.filter(([token, heard]) => token.key === heard.key
      && token.text.toLowerCase() !== heard.text.toLowerCase()).length,
    spokenDateSuffixes: strict.map ? strict.map.filter(target => target < 0).length : fuzzy.spokenDateSuffixes };
}
module.exports = { normalize, reconcileNarrationSpelling, describeNarrationMismatch };
