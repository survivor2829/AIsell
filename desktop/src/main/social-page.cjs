// Operates one platform page in the user's Chrome over the debugging pipe.
// Elements are found through the full DOM tree (closed shadow roots included)
// and clicked with real mouse events at their on-screen centre, so pages that
// hide controls inside web components behave as they do for a person.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const attr = (node, key) => { const list = node.attributes || []; const index = list.indexOf(key); return index >= 0 ? list[index + 1] : undefined; };
const ownText = (node) => (node.children || []).filter((child) => child.nodeType === 3).map((child) => child.nodeValue).join("").trim();
const kids = (node) => [...(node.children || []), ...(node.shadowRoots || []), ...(node.contentDocument ? [node.contentDocument] : [])];
const textOf = (node) => node.nodeType === 3 ? node.nodeValue : kids(node).map(textOf).join("");
const classes = (node) => String(attr(node, "class") || "").split(/\s+/).filter(Boolean);

// With `open`, the page is a new tab created for this task, so tabs Chrome restored
// from an earlier session are never mistaken for it.
// A headless Chrome names itself "HeadlessChrome" in its user agent and client hints, which a
// platform guarding against bots may answer with its login page. The tab opens blank, takes
// the plain Chrome identity, and only then goes to the platform.
async function plainIdentity(browser, sessionId) {
  const { userAgent = "", product = "" } = await browser.send("Browser.getVersion").catch(() => ({}));
  if (!/HeadlessChrome/.test(userAgent)) return;
  const fullVersion = (String(product).match(/\/([\d.]+)/) || [])[1] || "", major = fullVersion.split(".")[0] || "";
  const brands = [{ brand: "Google Chrome", version: major }, { brand: "Chromium", version: major }, { brand: "Not_A Brand", version: "24" }];
  await browser.send("Network.setUserAgentOverride", { userAgent: userAgent.replace(/HeadlessChrome/g, "Chrome"),
    userAgentMetadata: { brands, fullVersionList: brands.map((item) => ({ ...item, version: item.brand === "Not_A Brand" ? "24.0.0.0" : fullVersion })),
      fullVersion, platform: "Windows", platformVersion: "10.0.0", architecture: "x86", model: "", mobile: false } }, sessionId);
}

async function attachPage(browser, host, { timeoutMs = 30_000, open = "", hideHeadless = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  if (open) {
    const { targetId } = await browser.send("Target.createTarget", { url: hideHeadless ? "about:blank" : open });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    await browser.send("DOM.enable", {}, sessionId);
    const page = createPage(browser, sessionId);
    if (hideHeadless) { await plainIdentity(browser, sessionId); await page.navigate(open); }
    while (Date.now() <= deadline) {
      const [url, ready] = await Promise.all([page.url().catch(() => ""), page.evaluate("document.readyState").catch(() => "")]);
      if (url && url !== "about:blank" && ready === "complete") return page;
      await sleep(500);
    }
    throw Object.assign(new Error("platform page did not open"), { code: "SOCIAL_PAGE_MISSING" });
  }
  for (;;) {
    const { targetInfos = [] } = await browser.send("Target.getTargets");
    const target = targetInfos.find((item) => item.type === "page" && hostMatches(item.url, host));
    if (target) {
      const { sessionId } = await browser.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      await browser.send("DOM.enable", {}, sessionId);
      return createPage(browser, sessionId);
    }
    if (Date.now() > deadline) throw Object.assign(new Error("platform page did not open"), { code: "SOCIAL_PAGE_MISSING" });
    await sleep(500);
  }
}
function hostMatches(url, host) {
  try { const name = new URL(url).hostname; return name === host || name.endsWith(`.${host}`); } catch { return false; }
}

function fastQueryExpr(q) {
  const pred = q.kind === "text"
    ? `(el) => Array.from(el.childNodes || []).filter((c) => c.nodeType === 3).map((c) => c.nodeValue).join("").trim() === ${JSON.stringify(q.text)}`
    : q.kind === "class"
      ? `(el) => String(el.getAttribute("class") || "").split(/\\s+/).filter(Boolean).includes(${JSON.stringify(q.name)})`
      : q.value instanceof RegExp
        ? `(() => { const re = new RegExp(${JSON.stringify(q.value.source)}, ${JSON.stringify(q.value.flags)}); return (el) => re.test(el.getAttribute(${JSON.stringify(q.key)}) || ""); })()`
        : q.value === undefined
          ? `(el) => !el.hasAttribute(${JSON.stringify(q.key)})`
          : `(el) => el.getAttribute(${JSON.stringify(q.key)}) === ${JSON.stringify(q.value)}`;
  return `(() => {
    const match = ${pred};
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width >= 2 && r.height >= 2; };
    const walk = (root) => {
      if (!root) return null;
      const els = root.querySelectorAll ? root.querySelectorAll("*") : [];
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (match(el) && visible(el)) return el;
        if (el.shadowRoot) { const found = walk(el.shadowRoot); if (found) return found; }
        if (el.tagName === "IFRAME") { try { if (el.contentDocument) { const found = walk(el.contentDocument); if (found) return found; } } catch {} }
      }
      return null;
    };
    return walk(document);
  })()`;
}
const tagQuery = (fn, fastQuery) => Object.defineProperty(fn, "_fastQuery", { value: fastQuery });

function createPage(browser, sessionId) {
  let cachedTree = null, lastTreeAt = 0;
  const invalidateTree = () => { cachedTree = null; lastTreeAt = 0; };
  const send = (method, params = {}) => {
    if (typeof method === "string" && method.startsWith("Input.")) invalidateTree();
    return browser.send(method, params, sessionId);
  };
  // alert/confirm/beforeunload dialogs block every other call on the page; accept them so checks and navigation continue.
  browser.onEvent?.((message) => {
    if (message.sessionId === sessionId && message.method === "Page.javascriptDialogOpening") void send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
  });
  void send("Page.enable").catch(() => {});
  async function tree() {
    if (cachedTree && Date.now() - lastTreeAt < 80) return cachedTree;
    const { root } = await send("DOM.getDocument", { depth: -1, pierce: true });
    const nodes = [], parent = new Map();
    (function visit(node) { nodes.push(node); for (const child of kids(node)) { parent.set(child, node); visit(child); } })(root);
    const subtree = (node) => [node, ...kids(node).flatMap(subtree)];
    const ancestors = (node) => { const list = []; for (let current = parent.get(node); current; current = parent.get(current)) list.push(current); return list; };
    cachedTree = { nodes, parent, subtree, ancestors };
    lastTreeAt = Date.now();
    return cachedTree;
  }
  async function box(node) {
    try {
      const { model } = await send("DOM.getBoxModel", { backendNodeId: node.backendNodeId });
      if (!model || model.width < 2 || model.height < 2) return null;
      const q = model.border;
      return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4, width: model.width, height: model.height };
    } catch { return null; }
  }
  async function visible(node) { return Boolean(await box(node)); }
  async function mouse(point, click = true) {
    invalidateTree();
    const types = click ? ["mouseMoved", "mousePressed", "mouseReleased"] : ["mouseMoved"];
    for (const type of types) await send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: click ? "left" : "none", clickCount: type === "mouseMoved" ? 0 : 1 });
  }
  async function scrollTo(node) { await send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId }).catch(() => {}); }
  // A missing node is "not clicked", never an error: callers rely on that to know nothing was pressed.
  async function click(node) {
    invalidateTree();
    if (!node) return false;
    await scrollTo(node);
    const point = await box(node);
    if (!point) return false;
    await mouse(point);
    return true;
  }
  async function hover(node) { invalidateTree(); if (!node) return false; await scrollTo(node); const point = await box(node); if (point) await mouse(point, false); return Boolean(point); }
  async function findInJs(jsExpressionReturningElement) {
    const evaluated = await send("Runtime.evaluate", { expression: jsExpressionReturningElement, returnByValue: false });
    const objectId = evaluated?.result?.objectId;
    if (!objectId || evaluated?.result?.subtype === "null") return null;
    try {
      const described = await send("DOM.describeNode", { objectId });
      if (!described?.node) return null;
      return { ...described.node, backendNodeId: described.node.backendNodeId };
    } finally {
      await send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
  // First visible element matching the predicate, or null.
  async function find(predicate) {
    if (predicate?._fastQuery) {
      try {
        const hit = await findInJs(fastQueryExpr(predicate._fastQuery));
        if (hit) return hit;
      } catch {}
    }
    const view = await tree();
    for (const node of view.nodes) if (node.nodeType === 1 && predicate(node, view) && await visible(node)) return node;
    return null;
  }
  const byText = (text) => tagQuery((node) => ownText(node) === text, { kind: "text", text });
  const byClass = (name) => tagQuery((node) => classes(node).includes(name), { kind: "class", name });
  const byAttr = (key, value) => tagQuery((node) => value instanceof RegExp ? value.test(attr(node, key) || "") : attr(node, key) === value, { kind: "attr", key, value });
  async function call(node, functionDeclaration) {
    const { object } = await send("DOM.resolveNode", { backendNodeId: node.backendNodeId });
    const { result } = await send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration, returnByValue: true });
    return result.value;
  }
  // Selects the field's whole content and types over it like a keyboard would, so leftover or restored text is replaced.
  async function type(node, text) {
    invalidateTree();
    await scrollTo(node);
    await click(node);
    await call(node, `function () {
      this.focus();
      if (typeof this.select === "function" && (this.tagName === "INPUT" || this.tagName === "TEXTAREA")) { this.select(); return; }
      const range = document.createRange(); range.selectNodeContents(this);
      const selection = (this.getRootNode().getSelection ? this.getRootNode() : document).getSelection(); selection.removeAllRanges(); selection.addRange(range);
    }`);
    await send("Input.insertText", { text });
    await sleep(400);
  }
  async function valueOf(node) { return call(node, "function () { return String(this.value ?? this.innerText ?? this.textContent ?? '').trim(); }"); }
  async function evaluate(expression) { const { result } = await send("Runtime.evaluate", { expression, returnByValue: true }); return result.value; }
  async function url() { return evaluate("location.href"); }
  // Text of the whole page including shadow roots, for status words such as 上传中 or 验证码.
  async function text() { const view = await tree(); return textOf(view.nodes[0]); }
  // Rendered text including open shadow roots, without script or style text. 视频号 draws its
  // form inside a shadow root, so its upload progress is missing from document.body.innerText (2026-10-29).
  async function shownText() {
    return String(await evaluate(`(() => { const out = [document.body ? document.body.innerText : ""];
      const walk = (root) => { for (const element of root.querySelectorAll("*")) if (element.shadowRoot) { for (const child of element.shadowRoot.children) out.push(child.innerText || ""); walk(element.shadowRoot); } };
      walk(document); return out.join("\\n"); })()`) || "");
  }
  async function setFile(node, file) { invalidateTree(); await send("DOM.setFileInputFiles", { files: [file], backendNodeId: node.backendNodeId }); }
  async function navigate(target) {
    invalidateTree();
    const result = await send("Page.navigate", { url: target });
    if (result?.errorText) throw Object.assign(new Error(result.errorText), { code: "SOCIAL_NAVIGATION_FAILED" });
  }
  async function front() { await send("Page.bringToFront").catch(() => {}); }
  async function reload() { invalidateTree(); await send("Page.reload").catch(() => {}); }
  // Protocol events of this tab only (e.g. network failures kept as evidence); returns the unsubscribe.
  const onEvent = (listener) => browser.onEvent?.((message) => { if (message.sessionId === sessionId) listener(message); }) || (() => {});
  return { send, onEvent, tree, box, visible, mouse, click, hover, find, findInJs, byText, byClass, byAttr, call, type, valueOf, evaluate, url, text, shownText, setFile, navigate, front, reload };
}

// pageFor: a page on a tab the caller created and attached itself (e.g. to start network capture before navigating).
module.exports = { attachPage, pageFor: createPage, hostMatches, attr, ownText, textOf, classes, sleep };
