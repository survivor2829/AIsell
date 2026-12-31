// GEO: publishing an article on a media platform's own editor and asking Doubao a question, in the
// account's own Chrome profile. A channel opens after a real article went out on a real account, or at the
// user's request (Sohu, 2026-11-02). Every step reports what it could not find instead of guessing; a verification is left to
// the person at the window.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { findBrowser, launchBrowser } = require("./social-browser.cjs");
const { pageFor, attachPage, attr, textOf, sleep } = require("./social-page.cjs");

const fail = (code, message) => Object.assign(new Error(message), { code });
const VERIFY = /验证码|安全验证|拖动滑块|完成验证|请按住滑块|点击完成验证/;
const VERIFY_PROBE = `(() => {
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 40 || r.height <= 40) return false;
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const st = getComputedStyle(cur);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
      if (cur === document.body) break;
    }
    return true;
  };
  return [...document.querySelectorAll("iframe")].some((frame) => /captcha|verify/i.test(frame.src) && shown(frame))
    || [...document.querySelectorAll('[class*="captcha" i],[id*="captcha" i],[class*="verify-" i]')].some((el) => {
      if (!shown(el)) return false;
      if (/验证|滑块|安全|点选|图形/.test(el.innerText || "")) return true;
      return [...el.querySelectorAll("iframe, canvas")].some(shown);
    });
})()`;
// Compared without whitespace and the zero-width spaces editors insert.
const squash = (value) => String(value ?? "").replace(/[\s\u200b\u200c\u200d\u2060\ufeff]+/g, "");
const paragraphs = (body) => String(body || "").split(/\n+/).map((line) => line.trim()).filter(Boolean);
const shownText = async (page) => String(await page.evaluate("document.body ? document.body.innerText : ''").catch(() => "") || "");

async function pressEnter(page) {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}
// Types paragraph by paragraph, the way a person would, so the editor builds real paragraphs.
async function typeBody(page, editor, body) {
  await page.click(editor);
  await sleep(300);
  // An autosaved draft can be restored here; the confirmed text replaces it.
  await page.call(editor, `function () { this.focus(); const doc = this.ownerDocument; const range = doc.createRange(); range.selectNodeContents(this); const selection = doc.getSelection(); selection.removeAllRanges(); selection.addRange(range); }`);
  const lines = paragraphs(body);
  for (const [index, line] of lines.entries()) {
    await page.send("Input.insertText", { text: line });
    if (index < lines.length - 1) { await pressEnter(page); await sleep(40); }
  }
  await sleep(600);
}

function mimeForFile(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
}

const normalizeRichReadback = (text) => squash(
  String(text || "")
    .replace(/请点击此处输入图片描述|添加图片注释[^。\n]{0,30}|点击输入图片描述|输入图片说明/g, "")
    .replace(/[•·●▪◦]/g, "")
);

async function moveCaretToEnd(page, editor) {
  const res = await page.call(editor, `function () {
    const doc = this.ownerDocument;
    if (doc.activeElement && doc.activeElement !== this && this.contains(doc.activeElement)) {
      try { doc.activeElement.blur(); } catch {}
    }
    this.focus();
    const sel = doc.getSelection();
    if (!sel) return { ok: false, isProseMirror: false, needsParagraphKey: false };
    const isPM = Boolean(this.classList?.contains("ProseMirror") || this.pmViewDesc);
    const last = this.lastElementChild;
    const isPlainEditableP = Boolean(
      last && last.tagName === "P"
      && last.getAttribute("contenteditable") !== "false"
      && !last.querySelector("img, table, figure, [contenteditable='false']")
    );
    if (isPlainEditableP) {
      const range = doc.createRange();
      range.selectNodeContents(last);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      return { ok: true, isProseMirror: isPM, needsParagraphKey: false };
    }
    if (isPM) {
      const range = doc.createRange();
      range.selectNodeContents(this);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      return { ok: false, isProseMirror: true, needsParagraphKey: true };
    }
    const target = doc.createElement("p");
    target.appendChild(doc.createElement("br"));
    this.appendChild(target);
    const range = doc.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true, isProseMirror: false, needsParagraphKey: false };
  }`).catch(() => ({ ok: false, isProseMirror: false, needsParagraphKey: false }));
  if (res?.needsParagraphKey && typeof page.send === "function") {
    for (const [key, code, vk] of [
      ["Escape", "Escape", 27],
      ["End", "End", 35],
      ["ArrowDown", "ArrowDown", 40],
      ["ArrowRight", "ArrowRight", 39]
    ]) {
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk }).catch(() => {});
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk }).catch(() => {});
    }
    await pressEnter(page).catch(() => {});
    await sleep(80);
    await page.call(editor, `function () {
      const doc = this.ownerDocument;
      const sel = doc.getSelection();
      const last = this.lastElementChild;
      if (!sel || !last || last.tagName !== "P") return;
      const range = doc.createRange();
      range.selectNodeContents(last);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }`).catch(() => {});
  }
}

async function countEditorImages(page, editor) {
  if (typeof page.call !== "function" || !editor) return undefined;
  const count = await page.call(editor, `function () {
    const canCheckStyle = typeof getComputedStyle === "function";
    const isShown = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (typeof el.getBoundingClientRect !== "function") return true;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) return false;
      if (!canCheckStyle) return true;
      for (let c = el; c && c.nodeType === 1; c = c.parentElement) {
        const st = getComputedStyle(c);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
        if (c === document.body) break;
      }
      return true;
    };
    const isFailedWrap = (img, root) => {
      for (let cur = img; cur && cur !== root; cur = cur.parentElement) {
        if (!isShown(cur)) continue;
        const txt = (cur.innerText || "").trim();
        if (txt.length >= 2 && txt.length <= 40 && /^(?:图片)?上传失败|重新上传|点击重试|图片异常|上传中/.test(txt)) return true;
      }
      return false;
    };
    const imgs = [...this.querySelectorAll("img")].filter((img) => {
      const r = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
      return !(r.width > 0 && r.height > 0 && r.width <= 36 && r.height <= 36);
    });
    return imgs.filter((img) => {
      const src = String(img.getAttribute("src") || img.src || "");
      if (!src || src.startsWith("data:") || src.startsWith("blob:")) return false;
      if (img.complete === true && typeof img.naturalWidth === "number" && img.naturalWidth === 0) return false;
      if (/\\b(?:loading|upload[-_]?fail|upload[-_]?err|img[-_]?error|placeholder)\\b/i.test(src)) return false;
      return !isFailedWrap(img, this);
    }).length;
  }`).catch(() => undefined);
  return typeof count === "number" ? count : undefined;
}

async function editorImageSnapshot(page, editor) {
  if (typeof page.call === "function" && editor) {
    try {
      const snap = await page.call(editor, `function () {
        const canCheckStyle = typeof getComputedStyle === "function";
        const isShown = (el) => {
          if (!el || el.nodeType !== 1) return false;
          if (typeof el.getBoundingClientRect !== "function") return true;
          const r = el.getBoundingClientRect();
          if (r.width < 6 || r.height < 6) return false;
          if (!canCheckStyle) return true;
          for (let c = el; c && c.nodeType === 1; c = c.parentElement) {
            const st = getComputedStyle(c);
            if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
            if (c === document.body) break;
          }
          return true;
        };
        const isFailedWrap = (img, root) => {
          for (let cur = img; cur && cur !== root; cur = cur.parentElement) {
            if (!isShown(cur)) continue;
            const txt = (cur.innerText || "").trim();
            if (txt.length >= 2 && txt.length <= 40 && /^(?:图片)?上传失败|重新上传|点击重试|图片异常|上传中/.test(txt)) return true;
          }
          return false;
        };
        const imgs = [...this.querySelectorAll("img")].filter((img) => {
          const r = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
          return !(r.width > 0 && r.height > 0 && r.width <= 36 && r.height <= 36);
        });
        const ready = imgs.filter((img) => {
          const src = String(img.getAttribute("src") || img.src || "");
          if (!src || src.startsWith("data:") || src.startsWith("blob:")) return false;
          if (img.complete === true && typeof img.naturalWidth === "number" && img.naturalWidth === 0) return false;
          if (/\\b(?:loading|upload[-_]?fail|upload[-_]?err|img[-_]?error|placeholder)\\b/i.test(src)) return false;
          return !isFailedWrap(img, this);
        }).length;
        const emptyFigures = [...this.querySelectorAll("figure")].filter((fig) => !fig.querySelector("img")).length;
        const any = imgs.length + emptyFigures;
        const loadingImg = imgs.some((img) => /loading/i.test(String(img.getAttribute("src") || img.src || "")));
        const inlineUploadingLabel = [...this.querySelectorAll("figure, [data-block='true'], div, span")].some((el) => {
          if (el === this || !isShown(el)) return false;
          const t = (el.innerText || "").trim();
          return t.length >= 2 && t.length <= 24 && /^(?:(?:图片)?上传中|正在上传|\d{1,2}%)(?:\s*\d{1,2}%|\.{0,3}|…)?$/.test(t);
        });
        const pending = loadingImg || Boolean(this.querySelector("img[src^='blob:'], img[src^='data:']"))
          || [...this.querySelectorAll("progress, [role='progressbar'], [class*='uploading' i], [class*='loading' i], [class*='progress' i], [data-status='uploading'], [status='uploading']")].some((el) => isShown(el))
          || inlineUploadingLabel;
        return { ready, any, pending };
      }`);
      if (snap && typeof snap === "object" && typeof snap.ready === "number") {
        return { ready: snap.ready, any: Number(snap.any) || snap.ready, pending: Boolean(snap.pending) };
      }
    } catch {}
  }
  const ready = (await countEditorImages(page, editor)) ?? 0;
  return { ready, any: ready, pending: false };
}

async function pasteHtmlFragment(page, editor, html, fallbackLines) {
  await moveCaretToEnd(page, editor);
  const safeHtml = /<\/table>\s*$/i.test(String(html || "")) ? `${html}<p><br></p>` : String(html || "");
  const beforeNorm = normalizeRichReadback(await page.valueOf(editor));
  const plain = fallbackLines.join("\n");
  const expectedGain = normalizeRichReadback(plain).length;
  const dispatchPaste = () => page.call(editor, `function () {
    this.focus();
    const htmlStr = ${JSON.stringify(safeHtml)};
    const plainStr = ${JSON.stringify(plain)};
    let handled = false;
    try {
      const dt = new DataTransfer();
      dt.setData("text/html", htmlStr);
      dt.setData("text/plain", plainStr);
      const evt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
      this.dispatchEvent(evt);
      handled = evt.defaultPrevented;
    } catch {}
    if (!handled) {
      try { this.ownerDocument.execCommand("insertHTML", false, htmlStr); } catch {}
    }
  }`).catch(() => {});

  await dispatchPaste();
  await sleep(400);
  let afterNorm = normalizeRichReadback(await page.valueOf(editor));
  const neededGain = expectedGain > 0 ? Math.max(1, Math.floor(expectedGain * 0.72)) : 0;
  if (neededGain === 0 || afterNorm.length - beforeNorm.length >= neededGain) {
    await moveCaretToEnd(page, editor);
    await pressEnter(page);
    await sleep(60);
    return;
  }

  if (afterNorm.length - beforeNorm.length <= 6) {
    await moveCaretToEnd(page, editor);
    await sleep(150);
    await dispatchPaste();
    await sleep(400);
    afterNorm = normalizeRichReadback(await page.valueOf(editor));
    if (afterNorm.length - beforeNorm.length >= neededGain) {
      await moveCaretToEnd(page, editor);
      await pressEnter(page);
      await sleep(60);
      return;
    }
  }

  const missingLines = fallbackLines.filter((line) => {
    const normLine = normalizeRichReadback(line);
    return normLine.length > 0 && !afterNorm.includes(normLine);
  });
  await moveCaretToEnd(page, editor);
  for (const [index, line] of missingLines.entries()) {
    await page.send("Input.insertText", { text: line });
    if (index < missingLines.length - 1) { await pressEnter(page); await sleep(40); }
  }
  await pressEnter(page);
  await sleep(80);
  afterNorm = normalizeRichReadback(await page.valueOf(editor));
  const stillMissing = missingLines.filter((line) => {
    const normLine = normalizeRichReadback(line);
    return normLine.length >= 6 && !afterNorm.includes(normLine);
  });
  if (stillMissing.length) {
    await page.click(editor).catch(() => {});
    await sleep(80);
    await moveCaretToEnd(page, editor);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }).catch(() => {});
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }).catch(() => {});
    await sleep(60);
    await pressEnter(page).catch(() => {});
    await sleep(60);
    for (const [index, line] of stillMissing.entries()) {
      await page.send("Input.insertText", { text: line });
      if (index < stillMissing.length - 1) { await pressEnter(page); await sleep(40); }
    }
    await pressEnter(page);
    await sleep(80);
  }
}

async function removePendingEditorImages(page, editor) {
  if (typeof page.call !== "function" || !editor) return;
  await page.call(editor, `function () {
    const canCheckStyle = typeof getComputedStyle === "function";
    const isShown = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (typeof el.getBoundingClientRect !== "function") return true;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) return false;
      if (!canCheckStyle) return true;
      for (let c = el; c && c.nodeType === 1; c = c.parentElement) {
        const st = getComputedStyle(c);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
        if (c === document.body) break;
      }
      return true;
    };
    const removeWrap = (el) => {
      const wrap = el.closest("figure, [class*='ql-image'], [class*='image-package'], [class*='img-box'], [data-status='error'], [data-status='fail']") || el;
      try { wrap.querySelector("[class*='del' i], [class*='remove' i], [class*='close' i]")?.click?.(); } catch {}
      try { wrap.remove(); } catch {}
    };
    for (const img of [...this.querySelectorAll("img[src^='blob:'], img[src^='data:']")]) {
      removeWrap(img);
    }
    for (const img of [...this.querySelectorAll("img")]) {
      const r = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
      if (r.width > 0 && r.height > 0 && r.width <= 36 && r.height <= 36) continue;
      const src = String(img.getAttribute("src") || img.src || "");
      const broken = (img.complete === true && typeof img.naturalWidth === "number" && img.naturalWidth === 0)
        || /\\b(?:upload[-_]?fail|upload[-_]?err|img[-_]?error|placeholder)\\b/i.test(src);
      if (broken) removeWrap(img);
    }
    for (const el of [...this.querySelectorAll("figure, [class*='ql-image'], [class*='image-package'], [class*='img-box']")]) {
      if (!isShown(el)) continue;
      const txt = (el.innerText || "").trim();
      if (txt.length >= 2 && txt.length <= 40 && /^(?:图片)?上传失败|重新上传|点击重试|图片异常/.test(txt)) {
        removeWrap(el);
      }
    }
  }`).catch(() => {});
}

async function hasEditorImageUploadError(page, editor) {
  if (typeof page.call === "function" && editor) {
    const failedInEditor = await page.call(editor, `function () {
      const canCheckStyle = typeof getComputedStyle === "function";
      const isShown = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (typeof el.getBoundingClientRect !== "function") return true;
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) return false;
        if (!canCheckStyle) return true;
        for (let c = el; c && c.nodeType === 1; c = c.parentElement) {
          const st = getComputedStyle(c);
          if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) <= 0.05) return false;
          if (c === document.body) break;
        }
        return true;
      };
      for (const el of this.querySelectorAll("figure, [class*='image' i], [class*='img' i], [class*='upload' i], [data-status], [status], p, div, span")) {
        if (el === this || !isShown(el)) continue;
        const txt = (el.innerText || "").trim();
        if (txt.length >= 2 && txt.length <= 40 && /^(?:图片)?上传失败|重新上传|点击重试|图片上传失败|图片异常/.test(txt)) return true;
      }
      for (const fig of this.querySelectorAll("figure")) {
        if (!isShown(fig)) continue;
        if ([...fig.querySelectorAll("[class*='error' i], [class*='fail' i]")].some(isShown)) return true;
      }
      for (const img of this.querySelectorAll("img")) {
        const r = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
        if (r.width > 0 && r.height > 0 && r.width <= 36 && r.height <= 36) continue;
        const src = String(img.getAttribute("src") || img.src || "");
        if (/\\b(?:upload[-_]?fail|upload[-_]?err|img[-_]?error)\\b/i.test(src)) return true;
        if (img.complete === true && typeof img.naturalWidth === "number" && img.naturalWidth === 0 && src && !src.startsWith("blob:") && !src.startsWith("data:")) return true;
      }
      return false;
    }`).catch(() => false);
    if (failedInEditor) return true;
  }
  if (typeof page.evaluate === "function") {
    const toastFailed = await page.evaluate(`(() => /有图片\\/视频上传失败|图片上传失败|上传图片失败/.test(document.body?.innerText || ""))()`).catch(() => false);
    if (toastFailed) return true;
  }
  return false;
}

function hashSeedInt(seed) {
  const s = String(seed || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function prepareUploadImageFile(file, options = {}) {
  if (!file || !fs.existsSync(file)) return { uploadFile: file, cleanup: () => {} };
  const rawStat = fs.statSync(file);
  if (rawStat.size <= 0 || rawStat.size > 512 * 1024 * 1024) {
    throw fail("GEO_MEDIA_INVALID", "配图文件损坏或大小异常。");
  }
  const wantFingerprintRefresh = Boolean(options && options.refreshFingerprint);
  const isJpeg = /\.(?:jpe?g)$/i.test(file);
  const isPngOrWebp = /\.(?:png|webp)$/i.test(file);
  const withinDirectLimit = (isJpeg && rawStat.size <= 4_200_000)
    || (isPngOrWebp && rawStat.size <= 1_200_000)
    || (!isJpeg && !isPngOrWebp && rawStat.size <= 4_200_000);
  if (withinDirectLimit && !wantFingerprintRefresh) {
    return { uploadFile: file, cleanup: () => {} };
  }

  let ni = null;
  try { ni = require("electron")?.nativeImage || null; } catch {}
  if (!ni || typeof ni.createFromPath !== "function") {
    return { uploadFile: file, cleanup: () => {} };
  }
  let img = ni.createFromPath(file);
  if (!img || img.isEmpty()) {
    if (withinDirectLimit) return { uploadFile: file, cleanup: () => {} };
    throw fail("GEO_MEDIA_INVALID", "配图文件无法解码。");
  }

  let { width = 0, height = 0 } = typeof img.getSize === "function" ? img.getSize() : {};
  let jpegQuality = 92;
  if (wantFingerprintRefresh) {
    if (typeof img.crop === "function" && width >= 240 && height >= 160) {
      const h = hashSeedInt(`${options.variantSeed || ""}:${path.basename(file)}`);
      const trimPermilleX = 12 + (h % 11);
      const trimPermilleY = 12 + ((h >>> 4) % 11);
      const totalDx = Math.max(4, Math.round((width * trimPermilleX) / 1000));
      const totalDy = Math.max(4, Math.round((height * trimPermilleY) / 1000));
      const leftRatio = [0.35, 0.5, 0.65][(h >>> 8) % 3];
      const topRatio = [0.35, 0.5, 0.65][(h >>> 10) % 3];
      const cropRect = {
        x: Math.max(1, Math.round(totalDx * leftRatio)),
        y: Math.max(1, Math.round(totalDy * topRatio)),
        width: Math.max(160, width - totalDx),
        height: Math.max(120, height - totalDy)
      };
      const cropped = img.crop(cropRect);
      if (cropped && (typeof cropped.isEmpty !== "function" || !cropped.isEmpty())) {
        img = cropped;
        width = cropRect.width;
        height = cropRect.height;
      }
      jpegQuality = 90 + ((h >>> 12) % 4);
    } else if (withinDirectLimit) {
      return { uploadFile: file, cleanup: () => {} };
    }
  }

  const maxDim = Math.max(width, height);
  if (maxDim > 2560 && rawStat.size > 4_200_000 && typeof img.resize === "function") {
    const scale = 2560 / maxDim;
    img = img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: "best" });
  }
  let buf = img.toJPEG(jpegQuality);
  if (buf.length > 4_500_000) {
    buf = img.toJPEG(84);
  }
  if (buf.length > 4_500_000 && typeof img.resize === "function") {
    const cur = typeof img.getSize === "function" ? img.getSize() : { width, height };
    const curMax = Math.max(cur.width || 0, cur.height || 0);
    if (curMax > 2048) {
      const scale = 2048 / curMax;
      img = img.resize({ width: Math.max(1, Math.round(cur.width * scale)), height: Math.max(1, Math.round(cur.height * scale)), quality: "best" });
    }
    buf = img.toJPEG(82);
  }
  const tempFile = path.join(os.tmpdir(), `geo-up-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
  fs.writeFileSync(tempFile, buf);
  return { uploadFile: tempFile, cleanup: () => { try { fs.unlinkSync(tempFile); } catch {} } };
}

function convertPngToJpegFallback(file) {
  if (!/\.png$/i.test(String(file || ""))) {
    return { uploadFile: file, cleanup: () => {} };
  }
  let ni = null;
  try { ni = require("electron")?.nativeImage || null; } catch {}
  if (!ni || typeof ni.createFromPath !== "function") {
    return { uploadFile: file, cleanup: () => {} };
  }
  try {
    const img = ni.createFromPath(file);
    if (!img || img.isEmpty() || typeof img.toJPEG !== "function") {
      return { uploadFile: file, cleanup: () => {} };
    }
    const buf = img.toJPEG(92);
    if (!buf || !buf.length) return { uploadFile: file, cleanup: () => {} };
    const tempFile = path.join(os.tmpdir(), `geo-up-retry-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
    fs.writeFileSync(tempFile, buf);
    return { uploadFile: tempFile, cleanup: () => { try { fs.unlinkSync(tempFile); } catch {} } };
  } catch {
    return { uploadFile: file, cleanup: () => {} };
  }
}

async function insertInlineImage(page, editor, file, shouldStop = () => false, uploadOptions = null) {
  if (!file || !fs.existsSync(file)) throw fail("GEO_MEDIA_MISSING", "有配图文件不存在，已停止发布。");
  const prepared = prepareUploadImageFile(file, uploadOptions || {});
  const cleanups = [prepared.cleanup];
  try {
  const uploadFile = prepared.uploadFile;
  const uploadStat = fs.statSync(uploadFile);
  if (uploadStat.size <= 0 || uploadStat.size > 12 * 1024 * 1024) {
    throw fail("GEO_MEDIA_INVALID", "配图文件大小超出平台限制。");
  }
  const beforeSnap = await editorImageSnapshot(page, editor);
  const beforeCount = beforeSnap.ready;
  const beforeAny = Math.max(beforeCount, beforeSnap.any);
  const base64 = fs.readFileSync(uploadFile).toString("base64");
  const mime = mimeForFile(uploadFile);
  const fileName = path.basename(uploadFile);

  const dispatchImagePaste = async () => {
    await moveCaretToEnd(page, editor);
    return Boolean(await page.call(editor, `function () {
      this.focus();
      try {
        const raw = atob(${JSON.stringify(base64)});
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        const f = new File([bytes], ${JSON.stringify(fileName)}, { type: ${JSON.stringify(mime)} });
        const dt = new DataTransfer();
        dt.items.add(f);
        const evt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
        this.dispatchEvent(evt);
        return Boolean(evt.defaultPrevented);
      } catch { return false; }
    }`).catch(() => false));
  };

  let uploaded = false;
  let sawUploadError = false;
  let pastePrevented = false;
  const UPLOADING_TEXT_RE = /图片上传中|正在上传|正在校验|上传进度|(?:^|\n)\s*上传中(?:\s*\d{1,2}%|\.{0,3}|…)?\s*(?:$|\n)/;
  const pageUrl = typeof page.url === "function" ? String(await page.url().catch(() => "")) : "";
  const isZhihuPage = /zhuanlan\.zhihu\.com/i.test(pageUrl);

  const findInlineFileInput = async () => {
    let input = typeof page.findInJs === "function"
      ? await page.findInJs(`(() => {
          const blockedAnc = '#bjhNewsCover, .article-cover, [class*="cover" i], [id*="cover" i], [class*="video" i], [id*="video" i], [class*="avatar" i], [class*="attach" i]';
          const inputs = [...document.querySelectorAll('input[type="file"]')];
          return inputs.find((el) => {
            const acc = String(el.getAttribute("accept") || "").toLowerCase();
            if (!acc || (!/image|\\.(?:jpe?g|png|webp|gif|bmp)/.test(acc)) || (/video|audio/.test(acc) && !/image/.test(acc))) return false;
            return !el.closest(blockedAnc);
          }) || null;
        })()`).catch(() => null)
      : null;
    if (!input && typeof page.tree === "function") {
      const view = await page.tree();
      input = view.nodes.find((node) => {
        if (node.localName !== "input" || attr(node, "type") !== "file") return false;
        const acc = String(attr(node, "accept") || "").toLowerCase();
        if (!acc || (!/image|\.(?:jpe?g|png|webp|gif|bmp)/.test(acc)) || (/video|audio/.test(acc) && !/image/.test(acc))) return false;
        return !view.ancestors(node).some((anc) => /bjhNewsCover/i.test(String(attr(anc, "id") || ""))
          || /article-cover|cover|video|avatar|attach/i.test(`${attr(anc, "id") || ""} ${attr(anc, "class") || ""}`));
      });
    }
    return input;
  };

  const trySetFileUpload = async (targetFile) => {
    if (typeof page.setFile !== "function") return false;
    const preSnap = await editorImageSnapshot(page, editor);
    const hadStaleError = await hasEditorImageUploadError(page, editor);
    const staleFailedCount = Math.max(0, preSnap.any - preSnap.ready);

    let fileInput = await findInlineFileInput();
    // Never pop open Zhihu's blocking toolbar image modal when clipboard paste was already intercepted cleanly.
    if (!fileInput && typeof page.evaluate === "function" && !(isZhihuPage && pastePrevented && !sawUploadError)) {
      const openedPicker = await page.evaluate(`(() => {
        const btn = [...document.querySelectorAll("button")].find((b) => {
          const label = (b.getAttribute("aria-label") || b.innerText || "").trim();
          return (label === "图片" || label.includes("图片")) && !b.disabled && b.getClientRects().length;
        });
        if (!btn) return false;
        btn.click();
        return true;
      })()`).catch(() => false);
      if (openedPicker) {
        await sleep(600);
        fileInput = await findInlineFileInput();
      }
    }
    if (!fileInput) return false;

    await page.setFile(fileInput, targetFile);
    for (let tries = 0; tries < 50; tries++) {
      await sleep(500);
      if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
      if (typeof page.evaluate === "function") {
        await page.evaluate(`(() => {
          const btn = [...document.querySelectorAll(".Modal button, [role='dialog'] button")].find((b) => /^(?:插入图片|插入|确定|确认)(?:\\s*[（(]\\d+[)）])?$/.test((b.innerText || "").trim()) && !b.disabled && b.getClientRects().length);
          if (btn) btn.click();
        })()`).catch(() => {});
      }
      const snap = await editorImageSnapshot(page, editor);
      const uploadingText = UPLOADING_TEXT_RE.test(await shownText(page));
      const newUnready = Math.max(0, snap.any - staleFailedCount) > snap.ready;
      const pending = (!hadStaleError && snap.pending) || uploadingText || newUnready;
      if (snap.ready > beforeCount && !pending) {
        uploaded = true;
        return true;
      }
      if (tries >= 6 && !hadStaleError && !uploadingText && snap.ready <= beforeCount && await hasEditorImageUploadError(page, editor)) {
        sawUploadError = true;
        break;
      }
    }
    if (!uploaded) {
      if (typeof page.evaluate === "function") {
        await page.evaluate(`(() => {
          const btn = document.querySelector('.Modal-closeButton, .Modal button[aria-label*="关闭"], [role="dialog"] button[aria-label*="关闭"]')
            || [...document.querySelectorAll('.Modal button, [role="dialog"] button')].find((b) => /^[×✕✖]$|^关闭$|^取消$/.test((b.innerText || "").trim()) && b.getClientRects().length);
          if (btn) { btn.click(); return true; }
          return false;
        })()`).catch(() => {});
      }
      if (typeof page.send === "function") {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      }
      await sleep(300);
    }
    return uploaded;
  };

  if (isZhihuPage && typeof page.setFile === "function") {
    await trySetFileUpload(uploadFile);
    if (!uploaded && uploadFile !== file) {
      sawUploadError = false;
      await trySetFileUpload(file);
    }
    if (!uploaded) {
      if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
      await sleep(1200);
      sawUploadError = false;
      const retryMedia = convertPngToJpegFallback(file);
      cleanups.push(retryMedia.cleanup);
      await trySetFileUpload(retryMedia.uploadFile);
    }
  }

  const waitForPasteUpload = async (wasPrevented) => {
    const inactiveGracePolls = isZhihuPage ? 18 : 11;
    for (let poll = 0; poll < 45; poll++) {
      await sleep(500);
      if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
      const snap = await editorImageSnapshot(page, editor);
      const uploadingText = UPLOADING_TEXT_RE.test(await shownText(page));
      const pending = snap.pending || uploadingText || snap.any > snap.ready;
      if (snap.ready > beforeCount && !pending) {
        uploaded = true;
        return;
      }
      if (poll >= 3 && snap.ready <= beforeCount && await hasEditorImageUploadError(page, editor)) {
        sawUploadError = true;
        return;
      }
      const hasActivity = snap.ready > beforeCount || snap.any > beforeAny || snap.pending || uploadingText;
      if (!wasPrevented && !hasActivity && poll >= 3) return;
      if (wasPrevented && !hasActivity && poll >= inactiveGracePolls) return;
    }
  };

  if (!uploaded) {
    pastePrevented = await dispatchImagePaste();
    await waitForPasteUpload(pastePrevented);
  }

  if (!uploaded && pastePrevented) {
    let midSnap = await editorImageSnapshot(page, editor);
    let midUploadingText = UPLOADING_TEXT_RE.test(await shownText(page));
    let midErr = sawUploadError || await hasEditorImageUploadError(page, editor);
    // If the first paste already created an in-flight upload placeholder without error, wait for it
    // instead of wiping the DOM node and double-pasting a duplicate image (seen on Zhihu Draft.js).
    if (!midErr && midSnap.ready <= beforeCount && (midSnap.pending || midUploadingText || midSnap.any > beforeAny)) {
      for (let ext = 0; ext < 35; ext++) {
        await sleep(500);
        if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
        midSnap = await editorImageSnapshot(page, editor);
        midUploadingText = UPLOADING_TEXT_RE.test(await shownText(page));
        const pending = midSnap.pending || midUploadingText || midSnap.any > midSnap.ready;
        if (midSnap.ready > beforeCount && !pending) {
          uploaded = true;
          break;
        }
        if (await hasEditorImageUploadError(page, editor)) {
          sawUploadError = true;
          midErr = true;
          break;
        }
        if (!pending && midSnap.any <= beforeAny && midSnap.ready <= beforeCount) break;
      }
    }
    if (!uploaded && midSnap.ready <= beforeCount && (midErr || (!midSnap.pending && !midUploadingText && midSnap.any <= beforeAny))) {
      await removePendingEditorImages(page, editor);
      await sleep(600);
      sawUploadError = false;
      pastePrevented = await dispatchImagePaste();
      await waitForPasteUpload(pastePrevented);
    }
  }

  if (!uploaded) {
    const checkSnap = await editorImageSnapshot(page, editor);
    const checkUploadingText = UPLOADING_TEXT_RE.test(await shownText(page));
    const checkInFlight = !sawUploadError && (checkSnap.pending || checkUploadingText || checkSnap.any > beforeAny);
    if (checkSnap.ready > beforeCount || checkInFlight) {
      for (let wait = 0; wait < 20; wait++) {
        await sleep(500);
        if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
        const snap = await editorImageSnapshot(page, editor);
        const uploadingText = UPLOADING_TEXT_RE.test(await shownText(page));
        if (snap.ready > beforeCount && !snap.pending && !uploadingText && snap.any <= snap.ready) {
          uploaded = true;
          break;
        }
        if (snap.ready <= beforeCount && await hasEditorImageUploadError(page, editor)) {
          sawUploadError = true;
          break;
        }
      }
      if (!uploaded && checkSnap.ready > beforeCount) uploaded = true;
    }
  }

  if (!uploaded) {
    await removePendingEditorImages(page, editor);
    await sleep(200);
    await moveCaretToEnd(page, editor);
    await trySetFileUpload(uploadFile);
  }

  const finalSnap = await editorImageSnapshot(page, editor);
  if (finalSnap.ready <= beforeCount) {
    await removePendingEditorImages(page, editor);
    if (/zhuanlan\.zhihu\.com|mp\.sohu\.com/.test(pageUrl) || sawUploadError) {
      const errMsg = /mp\.sohu\.com/.test(pageUrl)
        ? "搜狐号有配图上传失败，已在点发布前自动停下以免报错，可直接点重发再试一次。"
        : isZhihuPage
          ? "知乎图片上传未成功（可能是知乎图床校验超时或页面临时限制）。请点眼睛图标打开知乎草稿检查后再试，或直接点重发。"
          : "平台正文配图上传失败，已在点发布前自动停下以免发出残缺图文，可直接点重发再试一次。";
      throw fail("GEO_MEDIA_UPLOAD_FAILED", errMsg);
    }
  }

  // Defensive dedup guard: if an editor double-handled a single paste/upload, trim trailing extras beyond beforeCount + 1.
  await page.call(editor, `function () {
    const imgs = [...this.querySelectorAll("img")].filter((img) => {
      const r = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
      if (r.width > 0 && r.height > 0 && r.width <= 36 && r.height <= 36) return false;
      const src = String(img.getAttribute("src") || img.src || "");
      if (!src || src.startsWith("data:") || src.startsWith("blob:")) return false;
      if (img.complete === true && typeof img.naturalWidth === "number" && img.naturalWidth === 0) return false;
      return !/\\b(?:loading|upload[-_]?fail|upload[-_]?err|img[-_]?error|placeholder)\\b/i.test(src);
    });
    if (imgs.length > ${beforeCount + 1}) {
      for (const extra of imgs.slice(${beforeCount + 1})) {
        try { (extra.closest("figure") || extra).remove(); } catch {}
      }
    }
  }`).catch(() => {});

  await sleep(450);
  await moveCaretToEnd(page, editor);
  await pressEnter(page);
  await sleep(120);
  } finally {
    for (const fn of cleanups) {
      try { fn(); } catch {}
    }
  }
}

async function writeRichBody(page, editor, job) {
  const blocks = job?.richPayload?.blocks;
  if (!Array.isArray(blocks) || !blocks.length) {
    return typeBody(page, editor, job.body);
  }
  await page.click(editor);
  await sleep(300);
  await page.call(editor, `function () {
    this.focus();
    const doc = this.ownerDocument;
    const range = doc.createRange();
    range.selectNodeContents(this);
    const selection = doc.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }`);
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await sleep(200);

  let htmlBuf = [];
  let textBuf = [];
  const flushHtml = async () => {
    if (!htmlBuf.length) return;
    const html = htmlBuf.join("");
    const lines = textBuf.slice();
    htmlBuf = [];
    textBuf = [];
    await pasteHtmlFragment(page, editor, html, lines);
  };

  let inlineImageIndex = 0;
  for (const block of blocks) {
    if (job.shouldStop?.()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
    if (block.type === "image") {
      await flushHtml();
      const isVectorChart = Boolean(block.isChart || block.kind === "chart" || block.kind === "table_card" || /^(?:chart|table_card)_/i.test(String(block.assetId || "")));
      const inlineIdx = inlineImageIndex++;
      await insertInlineImage(page, editor, block.file, job.shouldStop, {
        refreshFingerprint: Boolean(job?.richPayload?.refreshCoverFingerprints && !isVectorChart),
        variantSeed: `${job?.richPayload?.coverVariantSeed || job?.title || ""}:inline:${inlineIdx}`
      });
    } else if (block.type === "table" && block.html) {
      await flushHtml();
      const fb = block.fallbackText || block.text;
      const tableLines = fb ? String(fb).split("\n").filter(Boolean) : [];
      await pasteHtmlFragment(page, editor, `${block.html}<p><br></p>`, tableLines);
    } else if (block.html) {
      if (block.type === "h2" && htmlBuf.length > 0) await flushHtml();
      htmlBuf.push(block.html);
      const fb = block.fallbackText || block.text;
      if (fb) textBuf.push(...String(fb).split("\n").filter(Boolean));
    }
  }
  await flushHtml();
  await sleep(600);
}
// V8-side DOM fast-path walking document + open shadowRoots + same-origin iframes for visible elements,
// falling back to CDP tree/find when page.findInJs is unavailable or returns null.
async function findFast(page, jsExpr, predicate) {
  if (typeof page.findInJs === "function") {
    try {
      const hit = await page.findInJs(`(() => {
        const match = ${jsExpr};
        const visible = (el) => { const r = el.getBoundingClientRect(); return r.width >= 2 && r.height >= 2; };
        const walk = (root) => {
          if (!root) return null;
          const els = root.querySelectorAll ? root.querySelectorAll("*") : [];
          for (let i = 0; i < els.length; i++) {
            const el = els[i];
            if (match(el) && visible(el)) return el;
            if (el.shadowRoot) { const found = walk(el.shadowRoot); if (found) return found; }
            if (el.localName === "iframe") { try { if (el.contentDocument) { const found = walk(el.contentDocument); if (found) return found; } } catch {} }
          }
          return null;
        };
        return walk(document);
      })()`);
      if (hit) return hit;
    } catch {}
  }
  return page.find(predicate);
}
// A slow page, or a tip passing over it, holds a field back for a while: one look 8 seconds after opening
// failed Toutiao's body field on 2026-11-09 although the second try went through. Looks again each second.
async function findSoon(page, predicate, { tries = 22, shouldStop = () => false, between = null, jsExpr = null } = {}) {
  for (let left = tries; ; left--) {
    const node = jsExpr ? await findFast(page, jsExpr, predicate) : await page.find(predicate);
    if (node || left <= 0) return node;
    if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
    await between?.();
    await sleep(1000);
  }
}
// Short lines in which the platform itself says why (实名认证, 额度, 禁言…). Menu items are shorter than 6 characters.
const NOTICE = /实名|认证|限制|违规|异常|频繁|禁言|额度|封禁|风险|失败|必填|审核|登录|验证|动态/;
// Lines of the article itself, already typed into the editor, are the user's words and never a notice.
const FEED_NOISE_RE = /#[^#\n]{1,24}#|《[^》]{1,24}》/;
const noticesOf = (text, job = {}) => {
  const own = squash(`${job.title || ""}${job.body || ""}`);
  return [...new Set(String(text || "").split(/\n+/).map((line) => line.trim()).filter((line) => line.length >= 6 && line.length <= 40 && NOTICE.test(line) && !FEED_NOISE_RE.test(line) && !own.includes(squash(line))))].slice(0, 3);
};
// The page as it was when a publish stopped or could not be confirmed: what a diagnosis needs and a message cannot hold.
// A page that no longer answers does not hold the failure back: after 8 seconds it goes without a picture.
async function pageEvidence(page, step, job) {
  const { collectSocialPageProbe } = require("./social-page-probe.cjs");
  const evidence = { step, pageUrl: "", screenshot: "", notices: [], domProbe: null };
  const look = (async () => {
    evidence.pageUrl = String(await page.url()).replace(/[?#].*$/, "");
    evidence.notices = noticesOf(await shownText(page), job);
    evidence.screenshot = (await page.send("Page.captureScreenshot", { format: "png" }))?.data || "";
    evidence.domProbe = await collectSocialPageProbe(page, { module: "geo_publish", platform: job?.platform || "", step });
  })().catch(() => { /* A closed page leaves the failure without a picture. */ });
  let timer;
  await Promise.race([look, new Promise((resolve) => { timer = setTimeout(resolve, 8000); })]);
  clearTimeout(timer);
  return { ...evidence };
}

// Both text and confirmed inline images must read back intact before the publish button is touched (fail-closed).
function sameArticle({ title, body, imageCount }, job) {
  if (squash(title) !== squash(job.title)) return false;
  const expectedImages = job?.richPayload?.inlineImages?.length || 0;
  if (expectedImages > 0 && (typeof imageCount !== "number" || imageCount !== expectedImages)) return false;

  if (!job?.richPayload?.expectedPlainText) {
    return squash(body) === squash(paragraphs(job.body).join(""));
  }

  const actual = normalizeRichReadback(body);
  const wanted = normalizeRichReadback(job.richPayload.expectedPlainText);
  if (!wanted) return true;
  if (actual === wanted) return true;
  if (actual.length < Math.floor(wanted.length * 0.85) || actual.length > Math.ceil(wanted.length * 1.25)) return false;

  const anchors = (job.richPayload.blocks || [])
    .filter((b) => b && b.type !== "image" && b.type !== "table")
    .map((b) => normalizeRichReadback(b.text || b.fallbackText))
    .filter((t) => t.length >= 8);
  if (!anchors.length) return true;
  if (!anchors.slice(0, 2).some((a) => actual.includes(a)) || !anchors.slice(-2).some((a) => actual.includes(a))) return false;
  let hits = 0;
  for (const a of anchors) if (actual.includes(a)) hits += 1;
  return hits / anchors.length >= 0.85;
}

// While a verification is on screen the window comes to the front and the wait goes on; only the person passes it.
async function waitThroughVerify(page, done, { ms = 30_000, verifyMs = 10 * 60_000, shouldStop = () => false, onDetail = () => {}, hold = null } = {}) {
  let until = Date.now() + ms, waiting = false;
  for (;;) {
    if (shouldStop()) throw fail("GEO_STOPPED", "已停下。");
    // While a check is on screen nothing counts as finished, and a page that cannot be read does not end the wait.
    const words = hold ? await page.evaluate("document.body ? document.body.innerText : ''").then(String).catch(() => null) : "";
    const held = hold ? (words === null ? waiting : hold.test(words)) : false;
    if (!held) { const result = await done(); if (result) return result; }
    const blocked = held || Boolean(await page.evaluate(VERIFY_PROBE).catch(() => false));
    if (blocked && !waiting) { waiting = true; until = Date.now() + verifyMs; await page.front(); onDetail("平台要求验证：请在弹出的 Chrome 窗口里完成，完成后会自动继续。"); }
    if (!blocked && waiting) { waiting = false; until = Date.now() + ms; onDetail(""); }
    if (Date.now() > until) { if (blocked) throw fail("GEO_VERIFY_TIMEOUT", "平台的验证 10 分钟内没有完成，已停下。"); return null; }
    await sleep(1000);
  }
}

const ZHIHU = {
  id: "zhihu", name: "知乎", titleLimit: 100,
  home: "https://www.zhihu.com/signin", hosts: ["zhihu.com"], loginCookies: ["z_c0"],
  editorUrl: "https://zhuanlan.zhihu.com/write",
  loginRequired: (url) => /\/signin|\/signup/.test(url),
  async fill(page, job) {
    const dismissZhihuTips = () => page.evaluate(`(() => {
      for (const el of document.querySelectorAll('[role="tooltip"] button, .Popover-content button, [class*="Popover"] button, [class*="Tooltip"] button')) {
        const text = (el.innerText || el.getAttribute("aria-label") || "").trim();
        if (!text || /关闭|知道了|我知道了|close/i.test(text) || el.querySelector("svg")) {
          try { el.click(); } catch {}
        }
      }
    })()`).catch(() => {});
    const title = await findSoon(page, (node) => node.localName === "textarea" && /标题/.test(attr(node, "placeholder") || ""), { shouldStop: job.shouldStop, between: dismissZhihuTips, jsExpr: '(el) => el.localName === "textarea" && /标题/.test(el.getAttribute("placeholder") || "")' });
    if (!title) throw fail("GEO_FORM_CHANGED", "没有找到知乎的标题输入框，平台页面可能改版了。");
    await page.type(title, job.title);
    await dismissZhihuTips();
    const editor = await findSoon(page, page.byClass("public-DraftEditor-content"), { tries: 10, shouldStop: job.shouldStop, between: dismissZhihuTips });
    if (!editor) throw fail("GEO_FORM_CHANGED", "没有找到知乎的正文输入框，平台页面可能改版了。");
    await writeRichBody(page, editor, job);
    return { read: async () => ({ title: await page.valueOf(title), body: await page.valueOf(editor), imageCount: await countEditorImages(page, editor) }) };
  },
  publishButton: `[...document.querySelectorAll("button")].find((el) => el.innerText.trim() === "发布" && el.className.includes("Button--primary"))`,
  // A published article lands on its own page. The draft autosaved while typing lives at /p/<id>/edit, so
  // that address says nothing (2026-11-02: it read as published while the button still said 发布中).
  published: (url) => (/^https:\/\/zhuanlan\.zhihu\.com\/p\/\d+\/?(\?|#|$)/.test(url) ? { status: "public", url: url.split(/[?#]/)[0] } : null),
  // The creator centre's article list (read on the real account 2026-12-02): a row is the title, then 发布于 MM-DD.
  listUrl: "https://www.zhihu.com/creator/manage/creation/article",
  listReady: /共\s*\d+\s*条内容/,
  rows(text, clickedAtMs) {
    const lines = String(text).split(/\n/).map((line) => line.trim()).filter(Boolean), rows = [];
    for (let at = 1; at < lines.length; at++) {
      const day = lines[at].match(/^发布于\s*(?:(\d{4})-)?(\d{1,2})-(\d{1,2})$/);
      if (day) rows.push({ title: lines[at - 1], when: day[1] ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime() : nearYear(clickedAtMs, Number(day[2]), Number(day[3])), status: "public" });
    }
    return rows;
  },
  listed(text, job) {
    const lines = String(text).split(/\n/).map((line) => line.trim()).filter(Boolean);
    const at = lines.indexOf(job.title);
    if (at >= 0 && /审核中/.test(lines.slice(at + 1, at + 4).join(" "))) return { status: "reviewing", reason: "已提交，知乎审核通过后公开。" };
    // 知乎 shows only the day: the same day as the click or the next.
    const row = rowFor(ZHIHU.rows(text, job.clickedAtMs), text, { ...job, window: "day" }, ZHIHU_WINDOW);
    return !row || row.unclear ? row : { status: "public" };
  },
  covers: (text, job) => listCovers(ZHIHU.rows(text, job.clickedAtMs), text, new Date(new Date(job.clickedAtMs).setHours(0, 0, 0, 0)).getTime()),
  // The row's link has the title and then its date as its text.
  linkOf: (job) => `[...document.querySelectorAll("a[href]")].find((a) => (a.innerText || "").trim().split("\\n")[0].trim() === ${JSON.stringify(job.title)} && /zhuanlan\\.zhihu\\.com\\/p\\/\\d+/.test(a.href))?.href.split("?")[0] || ""`
};

// The centre of an element, only where it is itself on top: a tip or dialog over it would take the click.
const pointOf = (page, expression) => page.evaluate(`(() => { const el = ${expression}; if (!el || el.disabled) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null; const x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y); return top && (top === el || el.contains(top)) ? { x, y } : null; })()`);

// Reading a platform's own article list (头条 confirmed 2026-11-02, 知乎 2026-12-02). Lists show MM-DD without a
// year: the year is the one that puts the date nearest the click (31 December clicked, 01-01 listed: next year).
function nearYear(clickedAtMs, month, day, hour = 0, minute = 0) {
  const year = new Date(clickedAtMs).getFullYear();
  return [year - 1, year, year + 1].map((y) => new Date(y, month - 1, day, hour, minute).getTime())
    .sort((a, b) => Math.abs(a - clickedAtMs) - Math.abs(b - clickedAtMs))[0];
}
const listTotal = (text) => Number(String(text).match(/共\s*(\d+)\s*条内容/)?.[1] || Number.NaN);
// The list reaches back to the click (a row from before it shows, or every article is on the page): only then can
// "not on the list" mean anything. An article clicked weeks ago is past the first page.
const listCovers = (rows, text, clickedAtMs) => rows.some((row) => row.when <= clickedAtMs) || rows.length >= listTotal(text);
// 头条 lists an article at the time it was submitted: within half an hour of the click.
const TOUTIAO_WINDOW = [-60_000, 30 * 60_000], ZHIHU_WINDOW = [0, 2 * 86_400_000];
// This publication's row: same title, inside the window after the click, the nearest one. A republish of the same
// title later is another record's. The title on the page with no readable time is "unclear".
function rowFor(rows, text, job, [before, after]) {
  const clickedDay = job.window === "day" ? new Date(new Date(job.clickedAtMs).setHours(0, 0, 0, 0)).getTime() : job.clickedAtMs;
  const mine = rows.filter((row) => row.title === job.title && row.when >= clickedDay + before && row.when <= clickedDay + after)
    .sort((a, b) => a.when - b.when);
  if (mine.length) return mine[0];
  const shownTitles = String(text).split(/\n/).filter((line) => line.trim() === job.title).length;
  return shownTitles > rows.filter((row) => row.title === job.title).length ? { status: "unclear", unclear: true } : null;
}

const TOUTIAO = {
  id: "toutiao", name: "今日头条", titleLimit: 30,
  home: "https://mp.toutiao.com/", hosts: ["toutiao.com"], loginCookies: ["sessionid", "sso_uid_tt"],
  editorUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
  loginRequired: (url) => /\/auth\/page\/login|sso\.toutiao\.com|\/login/.test(url),
  async fill(page, job) {
    // A first-visit promotion, city-tag guide tooltip, or leftover 手机预览 overlay can cover the editor.
    const dismiss = () => page.evaluate(`(() => {
      const backEdit = [...document.querySelectorAll("button, [role='button'], a, span, div")]
        .filter((el) => !el.closest(".ProseMirror, [contenteditable='true']") && /^(?:返回编辑|退出预览)$/.test((el.textContent || "").replace(/\\s+/g, "")) && el.getClientRects().length)
        .at(-1);
      if (backEdit) (backEdit.closest("button, [role='button'], a") || backEdit).click();
      const closeBtn = [...document.querySelectorAll("svg.close-btn")].find((el) => el.getClientRects().length);
      if (closeBtn) closeBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      const iknow = [...document.querySelectorAll("button, a, span, div, p")].filter((el) => (el.textContent || "").trim() === "我知道了" && el.getClientRects().length).at(-1);
      if (iknow) iknow.click();
    })()`).catch(() => {});
    const scrollIntoViewCenter = (node) => node && page.call(node, `function () { this.scrollIntoView({ block: "center" }); }`).catch(() => {});
    await dismiss();
    await sleep(1200);
    const title = await findSoon(page, (node) => node.localName === "textarea" && /文章标题/.test(attr(node, "placeholder") || ""), { shouldStop: job.shouldStop, between: dismiss, jsExpr: '(el) => el.localName === "textarea" && /文章标题/.test(el.getAttribute("placeholder") || "")' });
    if (!title) throw fail("GEO_FORM_CHANGED", "没有找到头条的标题输入框，平台页面可能改版了。");
    await page.type(title, job.title);
    const editor = await findSoon(page, page.byClass("ProseMirror"), { tries: 15, shouldStop: job.shouldStop, between: dismiss });
    if (!editor) throw fail("GEO_FORM_CHANGED", "没有找到头条的正文输入框，平台页面可能改版了。");
    await writeRichBody(page, editor, job);
    await TOUTIAO.applyCover(page, job);
    await dismiss();
    await page.evaluate("window.scrollTo(0, document.body.scrollHeight)").catch(() => {});
    await sleep(600);
    await dismiss();
    // User decision 2026-12-21: exclusive 【今日头条专稿】 (never cross-posted to other platforms) enables
    // 头条首发 / 发布得更多收益 to enter Toutiao's cold-start first-publish boost pool; non-exclusive posts keep both off.
    const income = () => findFast(page, '(el) => (el.localName === "label" || String(el.getAttribute("class") || "").includes("byte-checkbox")) && /发布得更多收益/.test(el.textContent || "")', (node) => (node.localName === "label" || attr(node, "class")?.includes("byte-checkbox")) && /发布得更多收益/.test(textOf(node)));
    const firstPub = () => findFast(page, '(el) => el.localName === "label" && /头条首发/.test(el.textContent || "")', (node) => node.localName === "label" && /头条首发/.test(textOf(node)));
    const bottomFormReady = () => findFast(page, '(el) => el.localName === "label" && /头条首发|引用AI|取材网络|投放广告赚收益/.test(el.textContent || "")', (node) => node.localName === "label" && /头条首发|引用AI|取材网络|投放广告赚收益/.test(textOf(node)));
    const isOn = (node) => String(attr(node, "class") || "").includes("byte-checkbox-checked");
    let option = await income();
    let bottomReady = option ? true : Boolean(await bottomFormReady());
    for (let tries = 0; !option && !bottomReady && tries < 4; tries++) {
      await page.evaluate("window.scrollTo(0, document.body.scrollHeight)").catch(() => {});
      await dismiss();
      await sleep(800);
      option = await income();
      if (!option) bottomReady = Boolean(await bottomFormReady());
    }
    if (!option && !bottomReady) throw fail("GEO_FORM_CHANGED", "没有找到头条的「发布得更多收益」选项，确认不了它是否关闭，这篇没有发布。");
    if (job.exclusiveFirstPublish) {
      if (option && !isOn(option)) {
        await scrollIntoViewCenter(option);
        await sleep(200);
        await page.click(option);
        await sleep(400);
      }
      const fp = await firstPub();
      if (fp && !isOn(fp)) {
        await scrollIntoViewCenter(fp);
        await sleep(200);
        await page.click(fp);
        await sleep(300);
      }
    } else {
      if (option) {
        if (isOn(option)) { await scrollIntoViewCenter(option); await sleep(200); await page.click(option); await sleep(400); option = await income(); }
        if (!option || isOn(option)) throw fail("GEO_FORM_CHANGED", "没能取消头条的「发布得更多收益」，这篇没有发布。");
      }
      // 头条首发 claims the article appears nowhere else, which the software cannot know: it stays off.
      const claim = await findFast(page, '(el) => el.localName === "label" && String(el.getAttribute("class") || "").includes("byte-checkbox-checked") && /头条首发/.test(el.textContent || "")', (node) => node.localName === "label" && attr(node, "class")?.includes("byte-checkbox-checked") && /头条首发/.test(textOf(node)));
      if (claim) { await scrollIntoViewCenter(claim); await sleep(200); await page.click(claim); await sleep(300); }
    }
    // User preference 2026-12-18: do not attach AI-generated declaration labels unless explicitly requested.
    if (job.aiWritten) {
      const label = await findFast(page, '(el) => el.localName === "label" && /引用AI/.test(el.textContent || "")', (node) => node.localName === "label" && /引用AI/.test(textOf(node)));
      if (!label) throw fail("GEO_FORM_CHANGED", "没有找到头条的「引用AI」声明，平台页面可能改版了。");
      if (!isOn(label)) {
        await scrollIntoViewCenter(label);
        await sleep(200);
        await page.click(label);
        await sleep(400);
      }
    } else {
      const checkedAi = await findFast(page, '(el) => el.localName === "label" && String(el.getAttribute("class") || "").includes("byte-checkbox-checked") && /引用AI/.test(el.textContent || "")', (node) => node.localName === "label" && attr(node, "class")?.includes("byte-checkbox-checked") && /引用AI/.test(textOf(node)));
      if (checkedAi) {
        await scrollIntoViewCenter(checkedAi);
        await sleep(200);
        await page.click(checkedAi);
        await sleep(300);
      }
    }
    return { read: async () => ({ title: await page.valueOf(title), body: await page.valueOf(editor), imageCount: await countEditorImages(page, editor) }) };
  },
  async applyCover(page, job) {
    const coverFiles = (job?.richPayload?.coverFiles || []).filter((f) => f && fs.existsSync(f));
    const findRadio = (pattern, src) => findFast(
      page,
      `(el) => el.localName === "label" && String(el.getAttribute("class") || "").includes("byte-radio") && /${src}/.test(el.textContent || "")`,
      (node) => node.localName === "label" && attr(node, "class")?.includes("byte-radio") && pattern.test(textOf(node))
    );
    if (!coverFiles.length) {
      const noCover = await findRadio(/无封面/, "无封面");
      if (!noCover) throw fail("GEO_FORM_CHANGED", "没有找到头条的「无封面」选项，平台页面可能改版了。");
      await page.click(noCover);
      await sleep(600);
      return;
    }
    const wantCount = coverFiles.length >= 3 ? 3 : 1;
    let radio = wantCount === 3 ? await findRadio(/三图/, "三图") : await findRadio(/单图/, "单图");
    let targetCount = wantCount;
    if (!radio && wantCount === 3) {
      radio = await findRadio(/单图/, "单图");
      targetCount = 1;
    }
    if (radio) {
      await page.click(radio);
      await sleep(600);
    }
    const closeCoverModal = async () => {
      await page.evaluate(`(() => {
        const btns = [...document.querySelectorAll('.byte-modal-close-icon, .byte-drawer-close-icon, [aria-label="Close"], .byte-modal [class*="close"], [role="dialog"] [class*="close"]')].filter((el) => el.getClientRects().length);
        for (const el of btns) el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      })()`).catch(() => {});
      if (typeof page.send === "function") {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      }
      await sleep(300);
    };
    const countRenderedCovers = async () => Number(await page.evaluate(`document.querySelectorAll(".article-cover img, [class*='article-cover'] img").length`).catch(() => 0)) || 0;
    const inlineChartFlags = (job?.richPayload?.inlineImages || []).map((im) => Boolean(
      im?.isChart || im?.kind === "chart" || im?.kind === "table_card" || /^(?:chart|table_card)_/i.test(String(im?.assetId || ""))
    ));
    const MODAL_OPEN_PROBE = `Boolean([...document.querySelectorAll(".byte-modal, [role='dialog']")].some((el) => el.getClientRects().length && /正文图片|封面图尺寸|选择封面|裁剪封面|本地上传|上传图片/.test(el.innerText || "")))`;
    const uploadCoverSlots = async (count, { preferBodyPicker = false } = {}) => {
      const pickedBodySrcs = [];
      for (let idx = 0; idx < count; idx++) {
        if (idx > 0) {
          const alreadyFilled = await countRenderedCovers();
          if (alreadyFilled >= count) return alreadyFilled;
        }
        const addSlot = await pointOf(page, `(() => {
          const slots = [...document.querySelectorAll(".article-cover-add, .byte-upload-trigger, [class*='cover-add']")].filter((el) => el.getClientRects().length);
          return slots.find((el) => !el.querySelector("img")) || slots[${idx}] || slots[0] || null;
        })()`);
        if (addSlot) {
          await page.mouse(addSlot);
          await sleep(1000);
        }
        const findModalInput = () => (!preferBodyPicker && typeof page.findInJs === "function"
          ? page.findInJs(`document.querySelector(".byte-modal input[type='file'], [role='dialog'] input[type='file'], .article-cover input[type='file'], [class*='cover'] input[type='file']")`).catch(() => null)
          : Promise.resolve(null));
        let modalFileInput = await findModalInput();
        if (!preferBodyPicker && !modalFileInput && typeof page.findInJs === "function" && typeof page.evaluate === "function") {
          const switchedUploadTab = await page.evaluate(`(() => {
            const tabs = [...document.querySelectorAll(".byte-modal [role='tab'], .byte-modal .byte-tabs-header-title, [role='dialog'] [role='tab'], .byte-modal li, .byte-modal span")];
            const tab = tabs.find((el) => /^(?:本地上传|上传图片|本地图片)$/.test((el.textContent || "").trim()) && el.getClientRects().length);
            if (!tab) return false;
            tab.click();
            return true;
          })()`).catch(() => false);
          if (switchedUploadTab) {
            await sleep(450);
            modalFileInput = await findModalInput();
          }
        }
        if (modalFileInput && typeof page.setFile === "function") {
          const activePrepared = [];
          const prepOne = (file, slotNo) => {
            const p = prepareUploadImageFile(file, {
              refreshFingerprint: Boolean(job?.richPayload?.refreshCoverFingerprints),
              variantSeed: `${job?.richPayload?.coverVariantSeed || job?.title || ""}:tt:${slotNo}`
            });
            activePrepared.push(p);
            return p.uploadFile;
          };
          try {
            await page.setFile(modalFileInput, prepOne(coverFiles[idx], idx));
            await sleep(1200);
            let fedBatchExtras = false;
            for (let poll = 0; poll < 18; poll++) {
              await page.evaluate(`(() => {
                const btns = [...document.querySelectorAll(".byte-modal button, [role='dialog'] button")].filter((b) => b.getClientRects().length && !b.disabled);
                const nextBtn = btns.find((b) => /^下一步$/.test((b.innerText || "").trim()));
                if (nextBtn) { nextBtn.click(); return "next"; }
                const btn = btns.find((b) => /^(?:确定|确认|完成)(?:\\s*[\\(（]\\d+\\/\\d+[\\)）])?$/.test((b.innerText || "").trim()));
                if (btn) { btn.click(); return "ok"; }
                return "";
              })()`).catch(() => "");
              await sleep(450);
              const nowCovers = await countRenderedCovers();
              if (nowCovers >= idx + 1) break;
              // If Toutiao opened a single batch 3-cover modal where 确定(1/3) remains disabled until 3 files are uploaded:
              if (!fedBatchExtras && count === 3 && idx === 0 && poll >= 3 && coverFiles.length >= 3) {
                const waitingBatch3 = await page.evaluate(`Boolean([...document.querySelectorAll(".byte-modal, [role='dialog']")].some((el) => el.getClientRects().length && (/[12]\\s*\\/\\s*3/.test(el.innerText || "") || [...el.querySelectorAll("button")].some((b) => b.disabled && /^(?:确定|确认|完成)/.test((b.innerText || "").trim())))))`).catch(() => false);
                if (waitingBatch3) {
                  fedBatchExtras = true;
                  for (const extraIdx of [1, 2]) {
                    const nextIn = (await findModalInput()) || modalFileInput;
                    await page.setFile(nextIn, prepOne(coverFiles[extraIdx], extraIdx));
                    await sleep(900);
                  }
                }
              }
            }
            const stillOpen = await page.evaluate(`Boolean(document.querySelector(".byte-modal .article-cover-modal, .byte-modal input[type='file'], [role='dialog'] img") && ${MODAL_OPEN_PROBE})`).catch(() => false);
            if (stillOpen) await closeCoverModal();
          } finally {
            for (const p of activePrepared) p.cleanup();
          }
        } else {
          // Pick directly from valid already-uploaded article body images inside Toutiao's cover picker modal.
          // Query only <img> nodes (never both wrapper .image-item and inner <img>), dedupe by URL, and rank
          // natural 16:9/4:3 photos ahead of 820px/760px synthetic vector charts (process_flow, decision_tree, bento, table_card).
          const pickResult = await page.evaluate(`(() => {
            const chartByIdx = ${JSON.stringify(inlineChartFlags)};
            const used = new Set(${JSON.stringify(pickedBodySrcs)});
            for (const cImg of document.querySelectorAll(".article-cover img, [class*='article-cover'] img")) {
              const s = String(cImg.getAttribute("src") || cImg.src || "").split("?")[0];
              if (s) used.add(s);
            }
            const rawImgs = [...document.querySelectorAll(".byte-modal img, [role='dialog'] img")].filter((img) => {
              const rects = img.getClientRects();
              if (!rects || !rects.length) return false;
              const r = typeof img.getBoundingClientRect === "function" ? img.getBoundingClientRect() : { width: 120, height: 80 };
              return !(r.width > 0 && r.height > 0 && (r.width < 48 || r.height < 36));
            });
            const seenSrc = new Set();
            const seenBox = new Set();
            const candidates = [];
            for (let rawIdx = 0; rawIdx < rawImgs.length; rawIdx++) {
              const img = rawImgs[rawIdx];
              const normSrc = String(img.getAttribute("src") || img.src || "").split("?")[0];
              if (normSrc && seenSrc.has(normSrc)) continue;
              const box = img.closest("[class*='image-item'], [class*='cover-item'], [class*='pic-item'], li") || img.parentElement || img;
              if (seenBox.has(box)) continue;
              const txt = String(box?.innerText || img.parentElement?.innerText || "");
              if (/尺寸过小|不可选|像素不足/.test(txt)) continue;
              if (normSrc) seenSrc.add(normSrc);
              seenBox.add(box);
              const nw = Number(img.naturalWidth) || 0;
              const nh = Number(img.naturalHeight) || 0;
              const ratio = nw > 0 && nh > 0 ? nw / nh : 1.6;
              const isVectorChart = (chartByIdx.length === rawImgs.length && Boolean(chartByIdx[rawIdx]))
                || nw === 820 || nw === 1640 || nw === 760 || nw === 1520 || ratio > 2.08 || ratio < 0.65;
              candidates.push({
                img,
                target: img.closest("[class*='image-item'], [class*='cover-item'], [class*='pic-item'], li") || img,
                src: normSrc,
                alreadyUsed: Boolean(normSrc && used.has(normSrc)),
                isWideChart: isVectorChart
              });
            }
            candidates.sort((a, b) => (Number(a.alreadyUsed) - Number(b.alreadyUsed)) || (Number(a.isWideChart) - Number(b.isWideChart)));
            const fresh = candidates.filter((c) => !c.alreadyUsed);
            const pool = fresh.length ? fresh : candidates;
            const first = pool[0] || candidates[${idx}];
            if (!first) return { ok: false, srcs: [] };
            const chosenSrcs = [first.src].filter(Boolean);
            first.target.click();
            const findConfirm = () => [...document.querySelectorAll(".byte-modal button, [role='dialog'] button")]
              .find((b) => /^(?:确定|确认|完成|下一步)(?:\\s*[\\(（]\\d+\\/\\d+[\\)）])?$/.test((b.innerText || "").trim()) && b.getClientRects().length && !b.disabled);
            let btn = findConfirm();
            // When Toutiao opens a single batch 3-cover picker where 确定 unlocks only after 3 thumbnails are selected:
            if (!btn && ${count} === 3 && ${idx} === 0 && pool.length >= 3) {
              for (const extra of [pool[1], pool[2]]) {
                extra.target.click();
                if (extra.src) chosenSrcs.push(extra.src);
              }
              btn = findConfirm();
            }
            if (!btn) return { ok: false, srcs: [] };
            btn.click();
            return { ok: true, srcs: chosenSrcs };
          })()`).catch(() => ({ ok: false, srcs: [] }));
          const pickedOk = pickResult === true || Boolean(pickResult && pickResult.ok);
          if (Array.isArray(pickResult?.srcs)) {
            for (const s of pickResult.srcs) if (s && !pickedBodySrcs.includes(s)) pickedBodySrcs.push(s);
          }
          if (!pickedOk) {
            await closeCoverModal();
            break;
          }
          await sleep(800);
          await page.evaluate(`(() => {
            const btn = [...document.querySelectorAll(".byte-modal button, [role='dialog'] button")]
              .find((b) => /^(?:确定|确认|完成)(?:\\s*[\\(（]\\d+\\/\\d+[\\)）])?$/.test((b.innerText || "").trim()) && b.getClientRects().length && !b.disabled);
            if (btn) btn.click();
          })()`).catch(() => {});
          const stillOpen = await page.evaluate(MODAL_OPEN_PROBE).catch(() => false);
          if (stillOpen) {
            await closeCoverModal();
            break;
          }
        }
      }
      return countRenderedCovers();
    };

    let shownCovers = await uploadCoverSlots(targetCount);
    if (targetCount === 3 && shownCovers < 3) {
      await closeCoverModal();
      shownCovers = await uploadCoverSlots(3, { preferBodyPicker: true });
    }
    if (targetCount === 3 && shownCovers < 3) {
      await closeCoverModal();
      const singleRadio = await findRadio(/单图/, "单图");
      if (singleRadio) {
        await page.click(singleRadio);
        await sleep(500);
        shownCovers = await countRenderedCovers();
        if (shownCovers < 1) shownCovers = await uploadCoverSlots(1);
      }
    }
    if (shownCovers < 1) {
      // Final safe fallback so a cover-picker DOM change never leaves an invalid half-selected cover state.
      const noCover = await findRadio(/无封面/, "无封面");
      if (noCover) { await page.click(noCover); await sleep(500); }
    }
    await closeCoverModal();
  },
  publishButton: `[...document.querySelectorAll("button")].find((el) => (el.innerText || "").replace(/\\s+/g, "") === "预览并发布" && el.getClientRects().length)`,
  // 预览并发布 can stop at a preview with its own confirm button.
  confirmButton: `[...document.querySelectorAll("button")].find((el) => /^(确认发布|确定发布)$/.test((el.innerText || "").replace(/\\s+/g, "")) && el.getClientRects().length)`,
  // Landing on the article list says nothing by itself: the article must be listed, and its status decides.
  // Confirmed 2026-11-02: the list shows the title, then its time and 已发布.
  published(url, text, job) {
    if (!/\/profile_v4\/graphic\/articles/.test(url)) return null;
    const found = TOUTIAO.listed(text, job);
    return found && (found.status === "public" || found.status === "reviewing") ? found : null;
  },
  listReady: /共\s*\d+\s*条内容/,
  // A row is its title, then its own time, then its status. Read again later, a row the platform turned down is a
  // result as well; a row whose time or status cannot be read is "unclear", never taken as missing.
  rows(text, clickedAtMs) {
    const lines = String(text).split(/\n/).map((line) => line.trim()).filter(Boolean), rows = [];
    for (let at = 1; at < lines.length; at++) {
      const stamp = lines[at].match(/^(\d{2})-(\d{2}) (\d{2}):(\d{2})$/);
      if (stamp) rows.push({ title: lines[at - 1], when: nearYear(clickedAtMs, Number(stamp[1]), Number(stamp[2]), Number(stamp[3]), Number(stamp[4])), status: lines[at + 1] || "" });
    }
    return rows;
  },
  listed(text, job) {
    const row = rowFor(TOUTIAO.rows(text, job.clickedAtMs), text, job, TOUTIAO_WINDOW);
    if (!row || row.unclear) return row;
    if (/已发布/.test(row.status)) return { status: "public" };
    // 审核未通过 also says 审核: it is not "being reviewed".
    if (/未通过|不通过/.test(row.status)) return { status: "failed", confirmed: true, reason: "头条审核没通过，这篇没有公开。" };
    if (/审核/.test(row.status)) return { status: "reviewing", reason: "已提交，头条审核通过后公开。" };
    return { status: "unclear" };
  },
  covers: (text, job) => listCovers(TOUTIAO.rows(text, job.clickedAtMs), text, job.clickedAtMs),
  linkOf: (job) => `[...document.querySelectorAll("a[href]")].find((a) => (a.innerText || "").trim() === ${JSON.stringify(job.title)} && /toutiao\\.com\\/(item|article)\\//.test(a.href))?.href.split("?")[0] || ""`,
  // After 预览并发布 the editor does not always move on to the list (2026-11-09: published, never confirmed).
  // The list is then opened in a tab of its own, so the editor tab is left as it is.
  listUrl: "https://mp.toutiao.com/profile_v4/graphic/articles"
};

// Sohu and Baijiahao have not published on a real account yet. Their addresses, fields and steps were learned from
// another product's publisher, used with the user's word that the two companies have an agreement (2026-11-02); this
// is our own code. They refuse to click unless the page reads back the confirmed text, and only ever report
// "submitted, please check": the user settles the result on the platform until a real article has gone through.
const titleField = (page, name, shouldStop) => findSoon(page, (node) => (["input", "textarea"].includes(node.localName) || attr(node, "contenteditable") === "true") && /标题/.test(attr(node, "placeholder") || ""), { tries: 10, shouldStop, jsExpr: '(el) => (["input", "textarea"].includes(el.localName) || el.getAttribute("contenteditable") === "true") && /标题/.test(el.getAttribute("placeholder") || "")' })
  .then((node) => { if (!node) throw fail("GEO_FORM_CHANGED", `没有找到${name}的标题输入框，平台页面可能和预想的不同。`); return node; });
const pressByWords = async (page, words) => {
  const jsExpr = `(el) => ["button", "a", "span", "div", "label"].includes(el.localName) && ${JSON.stringify(words)}.includes((el.textContent || "").trim())`;
  const node = await findFast(page, jsExpr, (item) => ["button", "a", "span", "div", "label"].includes(item.localName) && words.includes(textOf(item).trim()));
  if (node) { await page.click(node); await sleep(800); }
  return Boolean(node);
};
const FILTER_TAB_LINE_RE = /^(?:全部|全部作品|全部内容|已发布|已发表|已上线|审核中|待审核|未通过|不通过|未过审|已退回|草稿|草稿箱)(?:\s*[\(（]?\d+[\)）]?)?$/u;
const STATUS_OR_META_LINE_RE = /审核|发布|发表|上线|未通过|不通过|已退回|未过审|阅读|展现|浏览|评论|点赞|收藏|推荐|\d{4}[-/.年]|\d{1,2}:\d{2}/u;
const REJECTED_STATUS_RE = /未通过|不通过|已退回|审核失败|未过审/u;
const PUBLISHED_STATUS_RE = /已发布|已发表|已上线/u;

// 搜狐号 writes no status on a published row; the counts above its list say it (real account 2026-12-22):
// 全部7已发布7审核中0未通过0草稿0定时发布0.
function listCounts(text) {
  const found = String(text || "").match(/全部\s*(\d+)\s*已发布\s*(\d+)\s*审核中\s*(\d+)\s*未通过\s*(\d+)/u);
  if (!found) return null;
  const [all, published, reviewing, rejected] = found.slice(1).map(Number);
  return { allPublished: all > 0 && all === published && !reviewing && !rejected, rejected };
}
const listedInPlatform = (name) => (text, job) => {
  const lines = String(text || "").split(/\n/).map((line) => line.trim()).filter(Boolean);
  const at = lines.indexOf(job.title);
  if (at < 0) return null;
  const counts = listCounts(text);
  if (counts?.allPublished) return { status: "public", reason: `已在${name}发布。` };
  // Collect lines strictly after this title, stopping at the next likely article title.
  const after = [];
  for (let i = at + 1; i < Math.min(lines.length, at + 6); i++) {
    const line = lines[i];
    if (line.length >= 14 && !STATUS_OR_META_LINE_RE.test(line)) break;
    after.push(line);
  }
  const afterText = after.join(" ");
  // Only include the single line above the title when it isn't part of a filter tab bar.
  const prevWindow = lines.slice(Math.max(0, at - 6), at);
  const tabLineCount = prevWindow.filter((line) => FILTER_TAB_LINE_RE.test(line)).length;
  const prevLine = at > 0 && tabLineCount < 2 && !/全部|草稿/u.test(lines[at - 1]) ? lines[at - 1] : "";
  const near = [prevLine, ...after].filter(Boolean).join(" ");
  const hasPublished = PUBLISHED_STATUS_RE.test(near);
  const hasRejectedAfter = REJECTED_STATUS_RE.test(afterText);
  if (hasPublished && !hasRejectedAfter) return { status: "public", reason: `已在${name}发布。` };
  // A row shows the article's own opening too: words like 未通过 there mean nothing when the list counts none.
  if (counts?.rejected !== 0 && (hasRejectedAfter || (REJECTED_STATUS_RE.test(prevLine) && !hasPublished))) {
    return { status: "failed", confirmed: true, reason: `${name}审核没通过，这篇没有公开。` };
  }
  if (/审核/u.test(near)) return { status: "reviewing", reason: `已提交，${name}审核通过后公开。` };
  return { status: "reviewing", reason: `已提交，${name}审核通过后公开。` };
};
// The public address on the platform's own list, from the link that carries this very title. None, or two articles of the
// same title, gives no link rather than a guess. Read on both real accounts 2026-12-22.
const titleLink = (address) => (job) => `(() => { const own = [...document.querySelectorAll("a[href]")].filter((a) => ${address}.test(a.href) && [(a.innerText || "").trim().split("\\n")[0].trim(), (a.getAttribute("title") || "").trim()].includes(${JSON.stringify(job.title)})).map((a) => a.href.split("#")[0]); return new Set(own).size === 1 ? own[0] : ""; })()`;
const listedOrSaid = (pattern, name) => {
  const checkListed = listedInPlatform(name);
  return (url, text, job) => {
    if (!pattern.test(url)) return null;
    const fromList = checkListed(text, job);
    if (fromList) return fromList;
    if (/提交成功|发布成功/.test(text) || (/\/success\b/i.test(url) && /正在审核中/.test(text))) {
      return /发布成功/.test(text) && !/审核/.test(text)
        ? { status: "public", reason: `已在${name}发布。` }
        : { status: "reviewing", reason: `已提交，${name}审核通过后公开。` };
    }
    return null;
  };
};
const BUTTON = (label) => `[...document.querySelectorAll("button,[role=button]")].find((el) => (el.innerText || "").trim() === ${JSON.stringify(label)} && el.getClientRects().length)`;

const SOHU = {
  id: "sohu", name: "搜狐号", titleLimit: 72,
  // ppinf is only the Sohu passport: acting on it interrupted the sign-in and the site still said 登录 (2026-11-02).
  // The site's own token comes after it.
  home: "https://mp.sohu.com/mpfe/v4/contentManagement/first/page", hosts: ["sohu.com"], loginCookies: ["umab_access_token"], recoverUrl: "https://mp.sohu.com/mpfe/v4/contentManagement/first/page",
  editorUrl: "https://mp.sohu.com/mpfe/v4/contentManagement/news/addarticle",
  loginRequired: (url) => /passport\.sohu|\/login/.test(url),
  holdText: /为了账号安全，需要短信验证/,
  // The first of these was seen on a real account (2026-11-02): without real-name verification the editor address goes back.
  blocked(url, text) {
    if (/账号已被平台禁言/.test(text)) return "这个搜狐号已被平台禁言，暂时不能发文章。";
    if (/今日发布额度已用完/.test(text)) return "这个搜狐号今天的发布额度用完了，明天再发。";
    if (/仅支持发布动态/.test(text)) return "这个搜狐号目前只能发动态，不能发文章。";
    // Seen on a real account 2026-11-09: the editor address showed 搜狐号未通过审核 and the form never came.
    // Only the account's own review counts: an article of the list marked 审核未通过 says nothing about the account.
    if (/(账号|搜狐号|自媒体号|入驻)[^\n]{0,8}(未通过审核|审核未通过)/.test(text)) return "这个搜狐号没有通过平台审核，暂时不能发文章。请到搜狐号后台按提示重新提交审核，通过后再发。";
    return /实名认证可解锁|实名认证后可解锁|您的账号未实名/.test(text) && !/addarticle/.test(url) ? "这个搜狐号还没有实名认证，平台不允许发文章。请先到搜狐号后台完成实名认证。" : "";
  },
  async fill(page, job) {
    const dismissSohuTips = () => page.evaluate(`(() => {
      const iknow = [...document.querySelectorAll("button, a, span, div")].filter((el) => /^(我知道了|知道了)$/.test((el.textContent || "").trim()) && el.getClientRects().length).at(-1);
      if (iknow) { try { iknow.click(); } catch {} }
    })()`).catch(() => {});
    await dismissSohuTips();
    let title = await findSoon(page, (node) => node.localName === "input" && /标题/.test(attr(node, "placeholder") || ""), { tries: 12, shouldStop: job.shouldStop, between: dismissSohuTips, jsExpr: '(el) => el.localName === "input" && /标题/.test(el.getAttribute("placeholder") || "")' });
    // The editor can also be reached from the site's own 发布内容 entry.
    if (!title && await pressByWords(page, ["发布内容"])) await sleep(4000);
    const refusal = this.blocked(String(await page.url()), await shownText(page));
    if (refusal) throw fail("GEO_ACCOUNT_NOT_READY", refusal);
    title = title || await titleField(page, this.name, job.shouldStop);
    await page.type(title, job.title);
    const editor = await findSoon(page, (node) => attr(node, "contenteditable") === "true" && String(attr(node, "class") || "").includes("ql-editor"), { tries: 10, shouldStop: job.shouldStop, between: dismissSohuTips, jsExpr: '(el) => el.getAttribute("contenteditable") === "true" && String(el.getAttribute("class") || "").includes("ql-editor")' });
    if (!editor) throw fail("GEO_FORM_CHANGED", "没有找到搜狐号的正文输入框，平台页面可能和预想的不同。");
    await writeRichBody(page, editor, job);
    await dismissSohuTips();
    for (let w = 0; w < 20; w++) {
      const snap = await editorImageSnapshot(page, editor);
      if (!snap.pending) break;
      await sleep(500);
    }
    if (await hasEditorImageUploadError(page, editor)) {
      throw fail("GEO_MEDIA_UPLOAD_FAILED", "搜狐号页面提示有图片上传失败，已停止提交，可直接点重发再试。");
    }
    // The required creation statement says what the article is.
    const statement = job.aiWritten ? "含有AI生成内容" : "无需声明";
    if (!await pressByWords(page, [statement])) throw fail("GEO_FORM_CHANGED", `没有找到搜狐号的「${statement}」声明，这篇没有发布。`);
    const chosen = await page.evaluate(`[...document.querySelectorAll("section#info-source-signature label, label[role=radio]")].some((el) => (el.innerText || "").trim() === ${JSON.stringify(statement)} && (el.getAttribute("aria-checked") === "true" || el.querySelector("input:checked") || /checked/i.test(el.className)))`);
    if (!chosen) throw fail("GEO_FORM_CHANGED", `没能选中搜狐号的「${statement}」，这篇没有发布。`);
    return { read: async () => ({ title: await page.valueOf(title), body: await page.valueOf(editor), imageCount: await countEditorImages(page, editor) }) };
  },
  rejected(url, text) {
    if (!/addarticle/.test(url)) return null;
    const m = String(text || "").match(/有图片\/视频上传失败[^。\n]{0,20}|标题不能为空|正文不能为空|今日发布额度已用完|账号已被平台禁言/);
    return m ? { status: "failed", confirmed: true, reason: `搜狐号提示「${m[0]}」，这篇没有发出，可直接点重发图标再试。` } : null;
  },
  publishButton: `document.querySelector("li.publish-report-btn.active:not(.disable-button)")`,
  confirmButton: BUTTON("确认发布"),
  listUrl: "https://mp.sohu.com/mpfe/v4/contentManagement/first/page",
  listReady: /^$/,
  covers: () => false,
  listed: listedInPlatform("搜狐号"),
  linkOf: titleLink(/^https?:\/\/(?:www|m)\.sohu\.com\/a\/\d+/),
  published: listedOrSaid(/mp\.sohu\.com\/mpfe\/v4\/contentManagement\/(?!news\/addarticle)/, "搜狐号")
};

const BAIJIAHAO = {
  id: "baijiahao", name: "百家号", titleLimit: 64, needsCover: true,
  home: "https://baijiahao.baidu.com/", hosts: ["baidu.com"], loginCookies: ["BDUSS", "BDUSS_BFESS"],
  // The edit address sends a signed-in account back to the home page; the site's own 发布作品 entry opens the editor (2026-11-02).
  editorUrl: "https://baijiahao.baidu.com/",
  async enter(page) {
    if (/\/builder\/rc\/edit/.test(String(await page.url()))) return;
    await page.evaluate(`(() => {
      const sels = '.cheetah-modal-close, [aria-label="Close" i], [aria-label="关闭"], [class*="modal" i] [class*="close" i], [class*="dialog" i] [class*="close" i], [class*="popup" i] [class*="close" i], [class*="guide" i] [class*="close" i]';
      for (const el of document.querySelectorAll(sels)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { try { el.click(); } catch {} }
      }
      for (const el of document.querySelectorAll("button, span, div, i, a")) {
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.height < 12 || r.width > 56 || r.height > 56) continue;
        const txt = (el.textContent || "").trim();
        if (txt === "×" || txt === "✕" || txt === "✖") { try { el.click(); } catch {} }
      }
    })()`).catch(() => {});
    if (typeof page.send === "function") {
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
    }
    await sleep(500);
    const findEntryExpr = `(document.querySelector("#home-publish-btn") || [...document.querySelectorAll("button, a, div, span")].find((el) => {
      const t = (el.innerText || "").trim();
      return (t === "发布图文" || t === "发布作品") && el.getClientRects().length;
    }) || null)`;
    const entry = await pointOf(page, findEntryExpr);
    if (entry) {
      await page.mouse(entry);
      await sleep(5000);
    }
    if (!/\/builder\/rc\/edit/.test(String(await page.url()))) {
      await page.evaluate(`(() => { const el = ${findEntryExpr}; if (el) el.click(); })()`).catch(() => {});
      await sleep(3500);
    }
    if (!/\/builder\/rc\/edit/.test(String(await page.url()))) {
      await page.navigate("https://baijiahao.baidu.com/builder/rc/edit?type=news");
      await sleep(5000);
    }
    const finalUrl = String(await page.url());
    if (BAIJIAHAO.loginRequired(finalUrl)) throw fail("GEO_LOGIN_REQUIRED", "百家号需要重新扫码登录。");
    if (!/\/builder\/rc\/edit/.test(finalUrl)) throw fail("GEO_FORM_CHANGED", "点了「发布作品」没有进入写文章页面。");
  },
  loginRequired: (url) => /passport\.baidu|\/login/.test(url),
  holdText: /百度安全验证|请完成下方验证/,
  blocked: (_url, text) => /注册百家号|申请入驻/.test(text) ? "这个账号还没有开通百家号，请先到百家号后台完成注册和认证。" : "",
  async fill(page, job) {
    const title = await findSoon(page, (node) => node.localName === "div" && attr(node, "contenteditable") === "true" && /-editor\b/.test(String(attr(node, "class") || "")), { tries: 15, shouldStop: job.shouldStop, jsExpr: '(el) => el.localName === "div" && el.getAttribute("contenteditable") === "true" && /-editor\\b/.test(String(el.getAttribute("class") || ""))' });
    if (!title) throw fail("GEO_FORM_CHANGED", "没有找到百家号的标题输入框，平台页面可能和预想的不同。");
    await page.type(title, job.title);
    // The article body is the body of an iframe.
    const editor = await findSoon(page, (node) => node.localName === "body" && attr(node, "contenteditable") === "true", { tries: 10, shouldStop: job.shouldStop, jsExpr: '(el) => el.localName === "body" && el.getAttribute("contenteditable") === "true"' });
    if (!editor) throw fail("GEO_FORM_CHANGED", "没有找到百家号的正文输入框，平台页面可能和预想的不同。");
    await writeRichBody(page, editor, job);
    await this.setCover(page, job.coverFile, job);
    // User preference 2026-12-18: do not attach AI-generated declaration labels unless explicitly requested.
    if (job.aiWritten) {
      const label = await findFast(page, '(el) => el.localName === "label" && /采用AI生成内容/.test(el.textContent || "")', (node) => node.localName === "label" && /采用AI生成内容/.test(textOf(node)));
      if (!label) throw fail("GEO_FORM_CHANGED", "没有找到百家号的「采用AI生成内容」声明，这篇没有发布。");
      if (!String(attr(label, "class") || "").includes("checkbox-wrapper-checked")) await page.click(label);
      await sleep(500);
      const on = await findFast(page, '(el) => el.localName === "label" && /采用AI生成内容/.test(el.textContent || "") && String(el.getAttribute("class") || "").includes("checkbox-wrapper-checked")', (node) => node.localName === "label" && /采用AI生成内容/.test(textOf(node)) && String(attr(node, "class") || "").includes("checkbox-wrapper-checked"));
      if (!on) throw fail("GEO_FORM_CHANGED", "没能勾选百家号的「采用AI生成内容」，这篇没有发布。");
    } else {
      const checkedBjhAi = await findFast(page, '(el) => el.localName === "label" && /采用AI生成内容/.test(el.textContent || "") && String(el.getAttribute("class") || "").includes("checkbox-wrapper-checked")', (node) => node.localName === "label" && /采用AI生成内容/.test(textOf(node)) && String(attr(node, "class") || "").includes("checkbox-wrapper-checked"));
      if (checkedBjhAi) {
        await page.click(checkedBjhAi);
        await sleep(300);
      }
    }
    return { read: async () => ({ title: await page.valueOf(title), body: await page.valueOf(editor), imageCount: await countEditorImages(page, editor) }) };
  },
  // A cover is required. A missing step stops here, before the publish button is touched.
  async setCover(page, file, job = null) {
    // A scripted click does not open the dialog; a real one on 选择封面 does (2026-11-02). 点击本地上传 is left alone:
    // it would open a Windows file dialog, and the dialog's own input takes the file directly.
    let opened = await pointOf(page, `[...document.querySelectorAll("#bjhNewsCover *")].filter((el) => (el.innerText || "").trim() === "选择封面" && el.getClientRects().length).at(-1)`);
    if (opened) await page.mouse(opened);
    else {
      // A restored draft already has a cover, possibly another article's: its 更换 button shows on hovering over it.
      const held = await pointOf(page, `document.querySelector("#bjhNewsCover img")`);
      if (held) { await page.mouse(held, false); await sleep(800); }
      const change = await pointOf(page, `[...document.querySelectorAll("#bjhNewsCover button")].find((el) => (el.innerText || "").trim() === "更换" && el.getClientRects().length)`);
      if (change) await page.mouse(change);
      opened = change;
    }
    if (!opened) throw fail("GEO_FORM_CHANGED", "没有找到百家号的封面入口，平台页面可能和预想的不同。");
    await sleep(1500);
    let input = typeof page.findInJs === "function"
      ? await page.findInJs("document.querySelector('.cheetah-modal input[type=\"file\"]')").catch(() => null)
      : null;
    if (!input) {
      const view = await page.tree();
      input = view.nodes.find((node) => node.localName === "input" && attr(node, "type") === "file" && view.ancestors(node).some((item) => String(attr(item, "class") || "").includes("cheetah-modal")));
    }
    if (!input) throw fail("GEO_FORM_CHANGED", "没有找到百家号的封面上传入口，平台页面可能和预想的不同。");
    const preparedCover = prepareUploadImageFile(file, {
      refreshFingerprint: Boolean(job?.richPayload?.refreshCoverFingerprints),
      variantSeed: `${job?.richPayload?.coverVariantSeed || job?.title || ""}:bjh`
    });
    let shown = false;
    try {
      await page.setFile(input, preparedCover.uploadFile);
      let pressed = false;
      let switchedToBodyThumb = false;
      for (let tries = 0; !shown && tries < 22; tries++) {
        await sleep(1000);
        // If local upload thumbnail broke after 8s while valid body-uploaded photo thumbnails exist in the same modal,
        // unselect the broken badge-1 thumbnail first (so selection count stays 1, never 2) and pick the first valid loaded photo.
        if (tries >= 8 && !switchedToBodyThumb) {
          const switched = await page.evaluate(`(() => {
            const modal = [...document.querySelectorAll(".cheetah-modal, [role='dialog']")].find((m) => m.getClientRects().length);
            if (!modal) return false;
            const imgs = [...modal.querySelectorAll("img")].filter((img) => {
              const r = img.getBoundingClientRect();
              return r.width >= 36 && r.height >= 36 && r.width <= 220 && r.height <= 220;
            });
            const broken = imgs.find((img) => img.complete && img.naturalWidth === 0);
            const valid = imgs.find((img) => img.complete && img.naturalWidth >= 200 && !String(img.src || "").startsWith("data:"));
            if (!broken || !valid) return false;
            (broken.closest("li, [class*='item'], div") || broken).click();
            (valid.closest("li, [class*='item'], div") || valid).click();
            return true;
          })()`).catch(() => false);
          if (switched) {
            switchedToBodyThumb = true;
            pressed = false;
            await sleep(800);
          }
        }
        const clickedNow = await page.evaluate(`(() => {
          const modal = [...document.querySelectorAll(".cheetah-modal, [role='dialog']")].find((m) => m.getClientRects().length && m.querySelector("button"));
          const scope = modal || document;
          const el = [...scope.querySelectorAll(".cheetah-modal button, button")].find((item) => /^确定/.test((item.innerText || "").trim()) && item.getClientRects().length && !item.disabled);
          if (!el) return false;
          if (${tries} < 5 && modal) {
            const spinning = [...modal.querySelectorAll("[class*='spin' i], [class*='loading' i], [class*='uploading' i], [class*='progress' i]")].some((s) => s.getClientRects().length);
            const imgs = [...modal.querySelectorAll("img")].filter((img) => img.getClientRects().length);
            const pendingImg = imgs.some((img) => !img.complete);
            if (spinning || pendingImg) return false;
          }
          el.click();
          return true;
        })()`).catch(() => false);
        if (clickedNow) pressed = true;
        if (!pressed) continue;
        await sleep(800);
        shown = Boolean(await page.evaluate(`(() => {
          const box = document.querySelector("#bjhNewsCover");
          const modalStillOpen = Boolean(document.querySelector(".cheetah-modal .cheetah-upload-select")?.getClientRects().length)
            || [...document.querySelectorAll(".cheetah-modal, [role='dialog']")].some((m) => m.getClientRects().length && [...m.querySelectorAll("button")].some((b) => /^确定/.test((b.innerText || "").trim()) && b.getClientRects().length));
          return Boolean(box) && !modalStillOpen && (Boolean(box.querySelector("img")) || /更换/.test(box.innerText || ""));
        })()`).catch(() => false));
        // If synthetic el.click() did not dismiss the modal after 2 attempts, also dispatch a real mouse click on 确定.
        if (!shown && tries >= 2 && typeof page.mouse === "function") {
          const pt = await pointOf(page, `[...document.querySelectorAll(".cheetah-modal button")].find((item) => /^确定/.test((item.innerText || "").trim()) && item.getClientRects().length && !item.disabled)`);
          if (pt && typeof pt.x === "number") {
            await page.mouse(pt);
            await sleep(800);
            shown = Boolean(await page.evaluate(`(() => {
              const box = document.querySelector("#bjhNewsCover");
              const modalStillOpen = Boolean(document.querySelector(".cheetah-modal .cheetah-upload-select")?.getClientRects().length)
                || [...document.querySelectorAll(".cheetah-modal, [role='dialog']")].some((m) => m.getClientRects().length && [...m.querySelectorAll("button")].some((b) => /^确定/.test((b.innerText || "").trim()) && b.getClientRects().length));
              return Boolean(box) && !modalStillOpen && (Boolean(box.querySelector("img")) || /更换/.test(box.innerText || ""));
            })()`).catch(() => false));
          }
        }
      }
    } finally {
      preparedCover.cleanup();
    }
    if (!shown) throw fail("GEO_FORM_CHANGED", "百家号的封面没有传成功，这篇没有发布。");
  },
  publishButton: `document.querySelector('[data-testid="publish-btn"]')`,
  confirmButton: BUTTON("确认发布"),
  listUrl: "https://baijiahao.baidu.com/builder/rc/content",
  listReady: /^$/,
  covers: () => false,
  listed: listedInPlatform("百家号"),
  linkOf: titleLink(/^https?:\/\/baijiahao\.baidu\.com\/s\?(?:[^#]*&)?id=\d+/),
  published: listedOrSaid(/baijiahao\.baidu\.com\/builder\/rc\/(?!edit)/, "百家号")
};

const DRIVERS = { zhihu: ZHIHU, toutiao: TOUTIAO, sohu: SOHU, baijiahao: BAIJIAHAO };

const DOUBAO = {
  name: "豆包", url: "https://www.doubao.com/chat/", hosts: ["doubao.com"], loginCookies: ["sessionid", "sessionid_ss"],
  // The page follows the browser's language: a Traditional-Chinese profile shows 登入 (seen 2026-11-26).
  loginRequired: (url, text) => /\/login/.test(url) || /手机号登录|扫码登录|登录后|手機號登入|掃碼登入|登入後|手機號登錄|掃碼登錄|登錄後/.test(text) && !/用[户戶]\d+/.test(text),
  input: `(() => { const sels = ['[data-testid="chat_input_input"][contenteditable="true"]', '[data-testid="chat_input_input"] [contenteditable="true"]', 'textarea[data-testid="chat_input_input"]', '[data-testid="chat_input_input"] textarea', '[contenteditable="true"]', 'textarea']; for (const sel of sels) { for (const el of document.querySelectorAll(sel)) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return el; } } return document.querySelector('[data-testid="chat_input_input"], [contenteditable="true"], textarea'); })()`,
  answer: `[...document.querySelectorAll('[data-testid="receive_message"]')].at(-1)?.querySelector('[data-testid="message_text_content"]')`,
  finished: `[...document.querySelectorAll('[data-testid="receive_message"]')].at(-1)?.querySelector('[data-testid="message_action_bar"]')`,
  answers: `document.querySelectorAll('[data-testid="receive_message"]').length`,
  // Shows once there is text and is greyed while a send is under way. Clicked from the page itself: it does not answer
  // mouse events sent from here.
  clickSend: `(() => { const el = document.querySelector('[data-testid="chat_input_send_button"]'); if (!el || el.disabled || el.getAttribute("aria-disabled") === "true") return false; el.click(); return true; })()`,
  referencesControl: `(() => { const all = [...document.querySelectorAll('[data-testid="receive_message"]')].at(-1)?.querySelectorAll("*") || []; const el = [...all].filter((node) => /参考|參考/.test(node.innerText || "") && (node.innerText || "").length < 30 && node.getClientRects().length).at(-1); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  // Each cited page is a numbered link inside the answer's message; the leading number is not part of its title.
  references: `[...[...document.querySelectorAll('[data-testid="receive_message"]')].at(-1).querySelectorAll('[data-testid="message_content"] a[href^="http"]')].filter((a) => /^\\s*\\d+[.、]/.test(a.innerText || "")).map((a) => ({ title: a.innerText.replace(/^\\s*\\d+[.、]\\s*/, "").replace(/\\s+/g, " ").trim().slice(0, 200), url: a.href })).slice(0, 50)`
};

DOUBAO.typed = `(() => { const el = ${DOUBAO.input}; if (!el) return ""; return typeof el.value === "string" ? el.value : (el.innerText || el.textContent || ""); })()`;
DOUBAO.conversation = /^\/chat\/[^/]+/;
DOUBAO.referencesBy = "mouse";
// Its page can pause mid-answer with the action bar already there (2026-12-22: ten of ten answers were kept cut off, one
// of them at 53 of 1006 characters, before the line naming the company). The conversation is opened again and read anew.
DOUBAO.saved = /^\/chat\/\d+$/;

// 千问, DeepSeek and 元宝: read from their real pages on 2026-11-26 (one question each, signed in with the user's
// accounts). Each answers with web search and lists its sources behind a "N篇来源 / N 个网页 / 引用 N 篇资料" control
// that opens a side panel; the panel gives each source's title and address.
const LOGIN_DIALOG = `[...document.querySelectorAll('[role="dialog"], [class*="modal" i], [class*="login" i]')].some((el) => el.getClientRects().length && /扫码登录|手机号登录|验证码登录|微信登录|登录后|掃碼登入|手機號登入|驗證碼登入|登入後|掃碼登錄|登錄後/.test(el.innerText || ""))`;
const QIANWEN = {
  name: "千问", url: "https://www.qianwen.com/", hosts: ["qianwen.com"], loginCookies: ["tongyi_sso_ticket"],
  loginShown: LOGIN_DIALOG,
  // The empty box shows its hint inside its own text; it takes typed text only after being focused from the page.
  input: `document.querySelector('[contenteditable="true"]')`,
  typed: `String(document.querySelector('[contenteditable="true"]')?.innerText || "").replace("向千问提问", "")`,
  focus: true, conversation: /^\/chat\/[^/]+/,
  answers: `document.querySelectorAll('[data-chat-answers-wrap]').length`,
  answer: `[...document.querySelectorAll('[data-chat-answers-wrap]')].at(-1)?.querySelector('.qk-markdown')`,
  finished: `(() => { const last = [...document.querySelectorAll('[data-chat-answers-wrap]')].at(-1); return Boolean(last?.querySelector('.qk-markdown-complete') && last.querySelector('[data-answer-feedback-toolbar]')); })()`,
  clickSend: `(() => { const isOk = (el) => el && !el.disabled && el.getAttribute("aria-disabled") !== "true" && el.getClientRects().length > 0; const el = document.querySelector('button[aria-label="发送消息"]') || [...document.querySelectorAll('button[aria-label*="发送"], [role="button"][aria-label*="发送"]')].find(isOk); if (!isOk(el)) return false; el.click(); return true; })()`,
  referencesControl: `[...document.querySelectorAll('[data-chat-answers-wrap]')].at(-1)?.querySelector('[class*="reference-wrap-"]')`, referencesBy: "mouse",
  references: `[...document.querySelectorAll('#qianwen-layout-right-panel [class*="source-item-"][data-click-extra]')].map((el) => { try { const x = JSON.parse(el.getAttribute("data-click-extra")); return { title: String(x.title || "").replace(/\\s+/g, " ").trim().slice(0, 200), url: String(x.url || x.ref_url || "") }; } catch { return null; } }).filter((row) => row && /^https?:\\/\\//.test(row.url)).slice(0, 50)`
};
const DEEPSEEK = {
  // Signed in shows only in the page's own storage (no cookie); a signed-out visitor is sent to /sign_in.
  name: "DeepSeek", url: "https://chat.deepseek.com/", hosts: ["chat.deepseek.com"], loginCookies: ["storage:userToken"],
  loginStorage: { url: "https://chat.deepseek.com/favicon.svg", key: "userToken", minLength: 40 }, gate: /^\/sign_in/,
  loginShown: `location.pathname.startsWith("/sign_in") || ${LOGIN_DIALOG}`,
  input: `document.querySelector('textarea')`, typed: `document.querySelector('textarea')?.value || ""`,
  conversation: /^\/a\/chat\/s\/[^/]+/,
  // GEO needs the answer that searched the web: 智能搜索 is switched on when it is off.
  prepare: `(() => { const el = [...document.querySelectorAll('.ds-toggle-button')].find((b) => /智能搜索|联网搜索/.test(b.innerText || "")); if (!el) return "none"; if (el.classList.contains("ds-toggle-button--selected")) return "on"; el.click(); return "switched"; })()`,
  answers: `document.querySelectorAll('.ds-assistant-message-main-content').length`,
  answer: `[...document.querySelectorAll('.ds-assistant-message-main-content')].at(-1)`,
  finished: `Boolean([...document.querySelectorAll('.ds-assistant-message-main-content')].at(-1)?.closest('[data-virtual-list-item-key]')?.querySelector('[aria-label="朗读"], [aria-label="Read aloud"], [aria-label="复制"], [aria-label="Copy"], [aria-label="重新生成"], [aria-label="Regenerate"]'))`,
  clickSend: `(() => { const isVisible = (el) => { if (!el) return false; if (el.disabled || el.getAttribute("aria-disabled") === "true") return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }; const explicit = [...document.querySelectorAll('[aria-label*="发送"], [aria-label*="Send"], button[type="submit"]')].find(isVisible); if (explicit) { explicit.click(); return true; } const ta = document.querySelector("textarea"); let box = ta?.parentElement || null; while (box && box.getBoundingClientRect().height < 420) { const btns = [...box.querySelectorAll('button, [role="button"]')].filter((b) => isVisible(b) && !b.classList.contains("ds-toggle-button") && b.querySelector("svg")); if (btns.length) { btns.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right); btns[0].click(); return true; } box = box.parentElement; } return false; })()`,
  referencesControl: `[...([...document.querySelectorAll('.ds-assistant-message-main-content')].at(-1)?.closest('[data-virtual-list-item-key]')?.querySelectorAll("span") || [])].filter((n) => /^[0-9]+ 个网页$/.test((n.innerText || "").trim())).at(-1)`, referencesBy: "mouse",
  // The panel's cards, plus the numbered links inside the answer (the panel list can be cut short).
  references: `(() => { const rows = [...document.querySelectorAll('a[href^="http"]')].filter((a) => a.querySelector('.search-view-card__title')).map((a) => ({ title: a.querySelector('.search-view-card__title').innerText.replace(/\\s+/g, " ").trim().slice(0, 200), url: a.href })); const seen = new Set(rows.map((row) => row.url)); for (const a of [...document.querySelectorAll('.ds-assistant-message-main-content')].at(-1)?.querySelectorAll('a[href^="http"]') || []) if (!seen.has(a.href)) { seen.add(a.href); rows.push({ title: "", url: a.href }); } return rows.slice(0, 50); })()`
};
const YUANBAO = {
  name: "元宝", url: "https://yuanbao.tencent.com/chat", hosts: ["tencent.com"], loginCookies: ["hy_token"],
  loginShown: LOGIN_DIALOG,
  input: `document.querySelector('.ql-editor[contenteditable="true"]')`, typed: `document.querySelector('.ql-editor[contenteditable="true"]')?.innerText || ""`,
  conversation: /^\/chat\/[^/]+\/[^/]+/,
  answers: `document.querySelectorAll('.agent-chat__list__item--ai').length`,
  // The answer can come in several parts, each marked done on its own while the next is still being written
  // (2026-11-26: a run stopped at 1283 of its characters). Done means every part is marked done and the send key is
  // no longer the stop key; the parts are read together.
  answer: `({ innerText: [...([...document.querySelectorAll('.agent-chat__list__item--ai')].at(-1)?.querySelectorAll('.hyc-content-md') || [])].map((el) => el.innerText).join("\\n") })`,
  finished: `(() => { const parts = [...([...document.querySelectorAll('.agent-chat__list__item--ai')].at(-1)?.querySelectorAll('.hyc-content-md') || [])]; const key = document.querySelector('#yuanbao-send-btn'); return parts.length > 0 && parts.every((el) => el.classList.contains('hyc-content-md-done')) && !(key && /sendStop/.test(key.className)); })()`,
  clickSend: `(() => { const el = document.querySelector('#yuanbao-send-btn'); if (!el || /disabled/.test(el.className)) return false; el.click(); return true; })()`,
  // An "install the desktop app" card can cover the control: clicked from the page itself.
  referencesControl: `[...document.querySelectorAll('.agent-chat__list__item--ai')].at(-1)?.querySelector('#search-guide-tool, [data-toolbar-type="citation"]')`, referencesBy: "dom",
  references: `[...document.querySelectorAll('#chatReferenceList .hyc-common-markdown__ref_card[data-url]')].map((el) => ({ title: (el.querySelector('.hyc-common-markdown__ref_card-title')?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 200), url: el.getAttribute("data-url") || "" })).filter((row) => /^https?:\\/\\//.test(row.url)).slice(0, 50)`
};
const ENGINE_PAGES = { doubao: DOUBAO, qianwen: QIANWEN, deepseek: DEEPSEEK, yuanbao: YUANBAO };

// Channels shown to the user. Each opens only after a real publish was confirmed on a real account.
const GEO_CHANNELS = [
  // Confirmed by a real article on 2026-11-02.
  { id: "toutiao", name: "今日头条", available: true, titleLimit: TOUTIAO.titleLimit },
  // Baijiahao: confirmed by a real article on 2026-11-02. Sohu: open without the trial mark at the user's request
  // (2026-11-02) while its account's real-name check was pending; its results are still left for the user to settle.
  { id: "baijiahao", name: "百家号", available: true, titleLimit: BAIJIAHAO.titleLimit },
  { id: "sohu", name: "搜狐号", available: true, titleLimit: SOHU.titleLimit },
  // Confirmed by a real article on 2026-11-02.
  { id: "zhihu", name: "知乎", available: true, titleLimit: ZHIHU.titleLimit }
];
// Assistants the software can ask: each was asked on a real account (豆包 2026-11-09; 千问, DeepSeek, 元宝 2026-11-26).
const GEO_ENGINES = ["doubao", "qianwen", "deepseek", "yuanbao"];
const GEO_ACCOUNT_PLATFORMS = {
  zhihu: { name: "知乎", home: ZHIHU.home, worksUrl: "https://www.zhihu.com/draft", hosts: ZHIHU.hosts, loginCookies: ZHIHU.loginCookies, gate: /^\/(signin|signup)/ },
  toutiao: { name: "今日头条", home: TOUTIAO.home, worksUrl: TOUTIAO.listUrl, hosts: TOUTIAO.hosts, loginCookies: TOUTIAO.loginCookies, gate: /\/login/ },
  sohu: { name: SOHU.name, home: SOHU.home, worksUrl: "https://mp.sohu.com/mpfe/v4/contentManagement/first/page", hosts: SOHU.hosts, loginCookies: SOHU.loginCookies, recoverUrl: SOHU.recoverUrl, gate: /\/login/ },
  baijiahao: { name: BAIJIAHAO.name, home: BAIJIAHAO.home, worksUrl: "https://baijiahao.baidu.com/builder/rc/content", hosts: BAIJIAHAO.hosts, loginCookies: BAIJIAHAO.loginCookies },
  doubao: { name: DOUBAO.name, home: DOUBAO.url, hosts: DOUBAO.hosts, loginCookies: DOUBAO.loginCookies },
  qianwen: { name: QIANWEN.name, home: QIANWEN.url, hosts: QIANWEN.hosts, loginCookies: QIANWEN.loginCookies },
  deepseek: { name: DEEPSEEK.name, home: DEEPSEEK.url, hosts: DEEPSEEK.hosts, loginCookies: DEEPSEEK.loginCookies, loginStorage: DEEPSEEK.loginStorage, gate: DEEPSEEK.gate },
  yuanbao: { name: YUANBAO.name, home: YUANBAO.url, hosts: YUANBAO.hosts, loginCookies: YUANBAO.loginCookies }
};

// Seen on the real page 2026-11-26: Enter sends, but the page can take more than three seconds to show it (the old
// 2.5 s check then closed the browser and cut the send off). Sent means the box emptied or went away, the page moved to
// a conversation address (/chat/local_… or /chat/<number>), or a new answer started. Only when Enter changed nothing is
// the page's send button clicked, once, and only while it is enabled: greyed means a send is under way.
async function sendQuestion(page, engine, { waitMs = 15_000, step = 500 } = {}) {
  const before = Number(await page.evaluate(engine.answers)) || 0;
  // Only a move to a conversation address counts: a page that opened on an old conversation proves nothing.
  const where = async () => { try { return new URL(String(await page.url())).pathname; } catch { return ""; } };
  const start = await where();
  const conversation = async () => { const now = await where(); return now !== start && engine.conversation.test(now); };
  const sent = async () => !squash(await page.evaluate(engine.typed)) || await conversation() || (Number(await page.evaluate(engine.answers)) || 0) > before;
  const settle = async () => { for (let waited = 0; waited < waitMs; waited += step) { await sleep(step); if (await sent()) return true; } return false; };
  // Focus the input explicitly and send Enter with nativeVirtualKeyCode before falling back to clickSend.
  await page.evaluate(`(() => { const el = ${engine.input}; if (el && typeof el.focus === "function") el.focus(); })()`).catch(() => {});
  // No text on the key event: with "\r" the editor types a line break instead of sending.
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  if (await settle()) return true;
  if (!(await page.evaluate(engine.clickSend))) return false;
  return settle();
}
// The saved answer: the conversation is loaded until two loads in a row read the same. "" when that never happens.
async function readSaved(page, site, { shouldStop = () => false, loads = 8, gap = 5000, step = 1000, tries = 15 } = {}) {
  const path = async () => { try { return new URL(String(await page.url())).pathname; } catch { return ""; } };
  for (let i = 0; i < tries && !site.saved.test(await path()); i++) { if (shouldStop()) throw fail("GEO_STOPPED", "已停下。"); await sleep(step); }
  if (!site.saved.test(await path())) return "";
  const address = String(await page.url());
  let before = "";
  for (let load = 0; load < loads; load++) {
    if (load) await sleep(gap);
    await page.navigate(address);
    let now = "", still = 0;
    for (let i = 0; i < tries && still < 3; i++) {
      if (shouldStop()) throw fail("GEO_STOPPED", "已停下。");
      await sleep(step);
      const text = String(await page.evaluate(`(${site.answer})?.innerText || ""`).catch(() => "") || "");
      still = text && text === now ? still + 1 : 0; now = text;
    }
    if (still >= 3 && now === before && await page.evaluate(`Boolean(${site.finished})`)) return now;
    before = still >= 3 ? now : "";
  }
  return "";
}
const sendDoubao = (page, options) => sendQuestion(page, DOUBAO, options);

const coverHtml = (title) => `<!doctype html><meta charset="utf-8"><body style="margin:0;width:800px;height:600px;display:flex;align-items:center;justify-content:center;padding:44px;box-sizing:border-box;background:#0f172a;font-family:'Microsoft YaHei',sans-serif"><div style="width:100%;height:100%;background:#ffffff;border-radius:18px;padding:54px 58px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;border-top:10px solid #1d4ed8"><div style="font-size:20px;font-weight:700;color:#1d4ed8;letter-spacing:0.06em">行业选型与实操指南</div><h1 style="margin:0;font-size:46px;line-height:1.38;color:#0f172a;font-weight:800">${String(title).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)}</h1><div style="height:4px;width:96px;background:#cbd5e1;border-radius:2px"></div></div></body>`;
async function makeCover(page, title) {
  await page.navigate(`data:text/html;charset=utf-8,${encodeURIComponent(coverHtml(title))}`);
  await sleep(800);
  const { data } = await page.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 800, height: 600, scale: 1 } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geo-cover-")), file = path.join(dir, "cover.png");
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  return { file, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// Probes whether a GEO media platform or AI engine session has expired on the server side.
// Called by createSocialAccounts during refresh() inside its headless browser; unclear pages return false.
async function geoPlatformSignedOut(browser, platformKey, { attach = attachPage, waitMs = 3000 } = {}) {
  const driver = DRIVERS[platformKey];
  const site = ENGINE_PAGES[platformKey];
  if (!driver && !site) return false;
  const targetUrl = driver ? driver.editorUrl : site.url;
  const page = await attach(browser, "", { open: targetUrl, hideHeadless: true, timeoutMs: 40_000 });
  await sleep(waitMs);
  const where = String(await page.url().catch(() => ""));
  const text = await shownText(page);
  if (VERIFY.test(text)) return false;
  if (driver) return Boolean(driver.loginRequired(where, text));
  if (platformKey === "doubao") return Boolean(DOUBAO.loginRequired(where, text));
  return Boolean(await page.evaluate(site.loginShown).catch(() => false));
}

function createGeoBrowserAdapter({ launch = launchBrowser, executable = findBrowser(), makePage = pageFor, attach = attachPage } = {}) {
  const open = new Set();
  // Read later, in a window nobody sees: the account's own article list, for one article (2026-12-02: 头条 and 知乎
  // lists read fine headless on the real accounts). Nothing is clicked or typed. "missing" only when the list itself
  // showed and the article was not on it; anything unclear is "unchecked" and is looked at again later.
  async function check({ platform, profileDir, title, clickedAtMs }) {
    const driver = DRIVERS[platform];
    // A platform whose list the software cannot read yet (搜狐号, 百家号): the person settles it.
    if (!driver?.listUrl || !driver.listed) return { status: "unsupported" };
    const browser = launch({ executable, profileDir, headless: true });
    open.add(browser);
    try {
      const page = await attach(browser, "", { open: driver.listUrl, hideHeadless: true, timeoutMs: 40_000 });
      const job = { title, clickedAtMs };
      let shown = false, covered = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        // The list can take well over 6 seconds to fill in (头条 2026-12-02): looked at every 2 seconds until it shows.
        for (let waited = 0; waited < 20_000; waited += 2000) {
          await sleep(2000);
          const where = String(await page.url()), text = await shownText(page);
          if (driver.loginRequired(where, text)) return { status: "signed_out" };
          // A check only a person can pass cannot be passed in a hidden window.
          if (VERIFY.test(text)) return { status: "unchecked" };
          if (platform === "zhihu" && /该账号类型无法开通创作中心/.test(text)) return { status: "unchecked" };
          const found = driver.listed(text, job);
          // The title is there but its time or status cannot be read: not missing, looked at again later.
          if (found?.unclear) return { status: "unchecked" };
          if (found) return driver.linkOf ? { ...found, url: String(await page.evaluate(driver.linkOf(job)).catch(() => "") || "") } : found;
          if (driver.listReady.test(text)) { shown = true; covered = covered || driver.covers(text, job); break; }
        }
        if (!attempt) await page.reload();
      }
      // Missing only when the list showed and reached back to the click.
      return { status: shown && covered ? "missing" : "unchecked" };
    } catch { return { status: "unchecked" }; }
    finally { open.delete(browser); await browser.close().catch(() => {}); }
  }
  async function withPage(profileDir, work) {
    const browser = launch({ executable, profileDir });
    open.add(browser);
    try {
      const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
      await browser.send("DOM.enable", {}, sessionId);
      return await work(makePage(browser, sessionId), browser);
    } finally { open.delete(browser); await browser.close().catch(() => {}); }
  }
  async function publish({ platform, profileDir, title, body, richPayload = null, aiWritten = false, exclusiveFirstPublish = false, shouldStop = () => false, onDetail = () => {}, beforeClick = () => {} }) {
    const driver = DRIVERS[platform];
    if (!driver) throw fail("GEO_CHANNEL_UNAVAILABLE", "这个平台还没开放发布。");
    return withPage(profileDir, async (page, browser) => {
      const job = { title, body, richPayload, aiWritten, exclusiveFirstPublish: Boolean(exclusiveFirstPublish), shouldStop };
      const existingCover = (richPayload?.coverFiles || []).find((f) => f && fs.existsSync(f));
      const cover = driver.needsCover && !existingCover ? await makeCover(page, title) : null;
      job.coverFile = existingCover || cover?.file;
      let step = "open";
      try {
      onDetail(`打开${driver.name}的写文章页面`);
      await page.navigate(driver.editorUrl);
      await sleep(8000);
      // A check only the person can pass (a text message, say) may stand before the editor.
      if (driver.holdText) await waitThroughVerify(page, async () => Boolean(await shownText(page)), { ms: 3000, shouldStop, onDetail, hold: driver.holdText });
      if (driver.loginRequired(String(await page.url()))) throw fail("GEO_LOGIN_REQUIRED", `${driver.name}需要重新扫码登录。`);
      const refusal = driver.blocked?.(String(await page.url()), await shownText(page));
      if (refusal) throw fail("GEO_ACCOUNT_NOT_READY", refusal);
      await driver.enter?.(page);
      step = "fill";
      onDetail("填写标题和正文");
      const form = await driver.fill(page, job);
      const readBack = await form.read();
      if (!sameArticle(readBack, job)) {
        let diag = "";
        if (job?.richPayload?.expectedPlainText) {
          const actual = normalizeRichReadback(readBack.body);
          const wanted = normalizeRichReadback(job.richPayload.expectedPlainText);
          const anchors = (job.richPayload.blocks || []).filter((b) => b && b.type !== "image" && b.type !== "table").map((b) => normalizeRichReadback(b.text || b.fallbackText)).filter((t) => t.length >= 8);
          const missing = anchors.filter((a) => !actual.includes(a));
          const headOk = anchors.slice(0, 2).some((a) => actual.includes(a));
          const tailOk = anchors.slice(-2).some((a) => actual.includes(a));
          diag = `（回读字数 ${actual.length}/${wanted.length}，插图 ${readBack.imageCount ?? "未知"}/${job.richPayload.inlineImages?.length || 0}，head=${headOk} tail=${tailOk} 缺段=${missing.length}/${anchors.length}：${missing.slice(0, 2).map((s) => s.slice(0, 14)).join(" | ")}）`;
        }
        throw fail("GEO_FORM_MISMATCH", `${driver.name}页面上的内容和你确认的不一致，没有发布。${diag}`);
      }
      await sleep(2000);
      if (driver.id === "toutiao") {
        await page.evaluate(`(() => {
          const iknow = [...document.querySelectorAll("button, a, span, div, p")].filter((el) => (el.textContent || "").trim() === "我知道了" && el.getClientRects().length).at(-1);
          if (iknow) iknow.click();
        })()`).catch(() => {});
        await sleep(300);
      }
      let point = await pointOf(page, driver.publishButton);
      for (let retry = 0; !point && retry < 2; retry++) {
        await sleep(400);
        point = await pointOf(page, driver.publishButton);
      }
      if (!point) throw fail("GEO_FORM_CHANGED", `没有找到${driver.name}可以点的发布按钮，可能还有必填项没有填。`);
      if (shouldStop()) throw fail("GEO_STOPPED", "已停下，这篇没有发。");
      step = "click";
      job.clickedAtMs = Date.now();
      beforeClick();
      await page.mouse(point);
      onDetail("已点发布，等平台确认");
      const checkRejected = async () => (typeof driver.rejected === "function" ? driver.rejected(String(await page.url()), await shownText(page), job) : null);
      if (driver.confirmButton) {
        await sleep(1500);
        const earlyReject = await checkRejected();
        if (earlyReject) return earlyReject;
        await sleep(1500);
        const confirm = await waitThroughVerify(page, async () => {
          const rej = await checkRejected();
          if (rej) return { __rejected: rej };
          return pointOf(page, driver.confirmButton);
        }, { ms: 12_000, shouldStop, onDetail, hold: driver.holdText });
        if (confirm?.__rejected) return confirm.__rejected;
        if (confirm) await page.mouse(confirm);
      }
      step = "result";
      const result = await waitThroughVerify(page, async () => {
        const rej = await checkRejected();
        if (rej) return rej;
        return driver.published(String(await page.url()), await shownText(page), job);
      }, { ms: 40_000, shouldStop, onDetail, hold: driver.holdText });
      if (result) return driver.linkOf ? { ...result, url: String(await page.evaluate(driver.linkOf(job)).catch(() => "") || result.url || "") } : result;
      if (driver.listUrl) {
        step = "verify";
        onDetail(`到${driver.name}的作品列表核对`);
        const listed = await checkList(browser, driver, job, { shouldStop, onDetail });
        if (listed) return listed;
      }
      const hint = (await shownText(page)).match(/[^\n]{0,30}(话题|必填|失败|审核|违规|频繁)[^\n]{0,30}/)?.[0] || "";
      const later = driver.listed ? "软件会去后台再查，不会重发。" : `在${driver.name}后台能看到这篇，软件不会重发。`;
      return { status: "unknown", reason: hint ? `已点发布，页面提示：${hint.slice(0, 100)}。${later}` : `已点发布，还没等到平台确认。${later}`, evidence: await pageEvidence(page, step, job) };
      } catch (error) {
        if (error?.code === "GEO_STOPPED") throw error;
        // A page that went to the sign-in or an account notice only late reads as a missing field: its own reason is said instead.
        if (error?.code === "GEO_FORM_CHANGED" && !job.clickedAtMs) {
          const where = String(await page.url().catch(() => "")), words = await shownText(page);
          if (driver.loginRequired(where, words)) throw Object.assign(fail("GEO_LOGIN_REQUIRED", `${driver.name}需要重新扫码登录。`), { evidence: await pageEvidence(page, step, job) });
          const refusal = driver.blocked?.(where, words);
          if (refusal) throw Object.assign(fail("GEO_ACCOUNT_NOT_READY", refusal), { evidence: await pageEvidence(page, step, job) });
        }
        error.evidence = await pageEvidence(page, step, job);
        // What the platform itself says on the page is the likeliest reason, so the person reads it too.
        if (error.code === "GEO_FORM_CHANGED" && error.evidence.notices.length) error.message = `${error.message} 页面上写着：「${error.evidence.notices[0]}」。`;
        throw error;
      } finally { cover?.remove(); }
    });
  }
  // The platform's own article list, in a new tab of the same window, read for this article and its link.
  async function checkList(browser, driver, job, { shouldStop, onDetail }) {
    try {
      const { targetId } = await browser.send("Target.createTarget", { url: driver.listUrl });
      const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
      await browser.send("DOM.enable", {}, sessionId);
      const list = makePage(browser, sessionId);
      const look = async () => { const found = driver.listed ? driver.listed(await shownText(list), job) : driver.published(String(await list.url()), await shownText(list), job); return found?.unclear ? null : found; };
      await sleep(5000);
      let result = await waitThroughVerify(list, look, { ms: 15_000, shouldStop, onDetail });
      // A list read straight after publishing can still miss the newest article.
      if (!result) { await list.reload(); await sleep(5000); result = await waitThroughVerify(list, look, { ms: 15_000, shouldStop, onDetail }); }
      if (!result) return null;
      return driver.linkOf ? { ...result, url: String(await list.evaluate(driver.linkOf(job)).catch(() => "") || result.url || "") } : result;
    } catch (error) {
      if (error?.code === "GEO_STOPPED") throw error;
      return null;
    }
  }
  // The page first shows a placeholder textarea and swaps in a rich-text box a few seconds later. Enter sends
  // (the send button does not answer mouse events from here); the box emptying is what proves it went out.
  async function ask({ engine = "doubao", profileDir, question, shouldStop = () => false, onDetail = () => {} }) {
    const site = ENGINE_PAGES[engine];
    if (!GEO_ENGINES.includes(engine) || !site) throw fail("GEO_CHANNEL_UNAVAILABLE", "这个 AI 还没接入。");
    const signedOut = async (page) => engine === "doubao" ? DOUBAO.loginRequired(String(await page.url()), await shownText(page)) : Boolean(await page.evaluate(site.loginShown));
    const needLogin = () => fail("GEO_LOGIN_REQUIRED", `${site.name}需要重新扫码登录。`);
    return withPage(profileDir, async (page) => {
      await page.navigate(site.url);
      const box = await waitThroughVerify(page, () => page.evaluate(`Boolean(${site.input})`), { ms: 40_000, shouldStop, onDetail });
      if (await signedOut(page)) throw needLogin();
      if (!box) throw fail("GEO_FORM_CHANGED", `没有找到${site.name}的输入框，平台页面可能改版了。`);
      await sleep(1500);
      if (site.prepare) { await page.evaluate(site.prepare); await sleep(500); }
      const spot = await page.evaluate(`(() => { const el = ${site.input}; if (!el) return null; const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (!spot) {
        if (await signedOut(page)) throw needLogin();
        throw fail("GEO_FORM_CHANGED", `没有找到${site.name}的输入框，平台页面可能改版了。`);
      }
      const fillInput = async (useExecCommand = false) => {
        const curSpot = await page.evaluate(`(() => { const el = ${site.input}; if (!el) return null; const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        if (curSpot) { await page.mouse(curSpot); await sleep(350); }
        if (site.focus) { await page.evaluate(`(${site.input})?.focus()`); await sleep(250); }
        // Clear any leftover draft before inserting the prompt so read-back matches the question.
        await page.evaluate(`(() => { const el = ${site.input}; if (!el) return; el.focus(); if (typeof el.select === "function") { el.select(); } else { const range = document.createRange(); range.selectNodeContents(el); const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(range); } })()`);
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
        if (useExecCommand) {
          await page.evaluate(`(() => { const el = ${site.input}; if (!el) return; el.focus(); const q = ${JSON.stringify(question)}; if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") { const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set; if (setter) setter.call(el, q); else el.value = q; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } else { document.execCommand("insertText", false, q); el.dispatchEvent(new Event("input", { bubbles: true })); } })()`);
        } else {
          await page.send("Input.insertText", { text: question });
        }
        await sleep(1200);
        return String(await page.evaluate(site.typed) || "");
      };
      let typed = await fillInput(false);
      if (squash(typed) !== squash(question)) typed = await fillInput(false);
      if (squash(typed) !== squash(question)) typed = await fillInput(true);
      if (squash(typed) !== squash(question)) {
        // Dismiss any late hydrating popover/dialog covering the editor, then retry once.
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }).catch(() => {});
        await sleep(1500);
        typed = await fillInput(false);
      }
      if (squash(typed) !== squash(question)) {
        const meta = await page.evaluate(`(() => { const el = ${site.input}; return { tag: el?.tagName || "", testid: el?.getAttribute?.("data-testid") || "" }; })()`).catch(() => ({ tag: "", testid: "" }));
        console.warn("[geo-ask] input mismatch", { engine, tag: meta.tag, testid: meta.testid, typedLen: typed.length, expectedLen: question.length });
        throw fail("GEO_FORM_MISMATCH", `${site.name}输入框里的问题和要问的不一致，没有发送。`);
      }
      if (!(await sendQuestion(page, site))) {
        if (await signedOut(page)) throw needLogin();
        throw fail("GEO_NOT_SENT", "问题没有发出去，可以再查一次。");
      }
      // Finished when the answer stops growing and the page marks it done (its action bar appears).
      let last = "", still = 0;
      const answered = await waitThroughVerify(page, async () => {
        const now = String(await page.evaluate(`(${site.answer})?.innerText || ""`) || "");
        still = now && now === last ? still + 1 : 0; last = now;
        return still >= 3 && await page.evaluate(`Boolean(${site.finished})`);
      }, { ms: 180_000, shouldStop, onDetail });
      if (!answered) throw fail("GEO_ANSWER_EMPTY", `${site.name}长时间没有答完，可以再查一次。`);
      if (site.saved) {
        last = await readSaved(page, site, { shouldStop });
        if (!last) throw fail("GEO_ANSWER_EMPTY", `没有读全${site.name}的回答，可以再查一次。`);
      }
      // Cited pages sit behind the sources control; opening it asks nothing new. No control means no search was used.
      let opened;
      if (site.referencesBy === "dom") opened = await page.evaluate(`(() => { const el = ${site.referencesControl}; if (!el) return false; el.click(); return true; })()`);
      else {
        const control = engine === "doubao" ? await page.evaluate(DOUBAO.referencesControl)
          : await page.evaluate(`(() => { const el = ${site.referencesControl}; if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
        if (control) await page.mouse(control);
        opened = Boolean(control);
      }
      if (!opened) return { answer: last, references: [] };
      await sleep(3000);
      const references = await page.evaluate(site.references);
      if (!Array.isArray(references)) return { answer: last, references: null };
      // A page can list the same source twice (panel and inline); each counts once.
      const seen = new Set();
      return { answer: last, references: references.filter((row) => row?.url && !seen.has(row.url) && seen.add(row.url)) };
    });
  }
  // Closing the browser ends whatever step is in flight.
  const stop = () => { for (const browser of open) void browser.close().catch(() => {}); };
  return { publish, check, ask, stop, dispose: stop };
}

module.exports = { makeCover, coverHtml, createGeoBrowserAdapter, geoPlatformSignedOut, sendDoubao, sendQuestion, readSaved, GEO_CHANNELS, GEO_ENGINES, GEO_ACCOUNT_PLATFORMS, DRIVERS, DOUBAO, ENGINE_PAGES, sameArticle, paragraphs, writeRichBody, countEditorImages, insertInlineImage, prepareUploadImageFile, hasEditorImageUploadError, waitThroughVerify, findSoon, findFast, noticesOf, VERIFY };
