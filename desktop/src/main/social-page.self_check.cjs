const assert = require("node:assert/strict");
const vm = require("node:vm");
const { performance } = require("node:perf_hooks");
const { pageFor, sleep } = require("./social-page.cjs");

function buildVmDom(nodeCount = 10) {
  const nodes = [];
  let nextId = 1;

  function makeEl(tag, { attrs = {}, text = "", rect = { width: 100, height: 30, top: 10, left: 10, bottom: 40, right: 110 }, shadowRoot = null } = {}) {
    const id = nextId++;
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      localName: tag.toLowerCase(),
      backendNodeId: id,
      attributes: Object.entries(attrs).flat(),
      childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
      children: [],
      shadowRoot,
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
      getBoundingClientRect: () => rect,
      querySelectorAll: (sel) => (sel === "*" ? collect(el) : [])
    };
    nodes.push(el);
    return el;
  }

  function collect(root) {
    const out = [];
    for (const child of root.children || []) {
      out.push(child);
      out.push(...collect(child));
    }
    return out;
  }

  const rootChildren = [];
  const shadowBtn = makeEl("button", { attrs: { "data-e2e": "shadow-btn", class: "btn primary" }, text: "阴影按钮" });
  const host = makeEl("div", {
    attrs: { id: "shadow-host" },
    shadowRoot: { querySelectorAll: (sel) => (sel === "*" ? [shadowBtn] : []) }
  });
  rootChildren.push(host);

  const textEl = makeEl("span", { attrs: { class: "label active" }, text: "取消" });
  const regexEl = makeEl("a", { attrs: { href: "https://www.douyin.com/video/123456", "data-key": "video-card" }, text: "视频" });
  rootChildren.push(textEl, regexEl);

  for (let i = 0; i < nodeCount; i++) {
    rootChildren.push(makeEl("div", { attrs: { class: `row-${i}`, "data-idx": String(i) }, text: `item-${i}` }));
  }
  const target = makeEl("button", { attrs: { class: "target-btn", "data-e2e": "target-2000" }, text: "目标" });
  rootChildren.push(target);

  const document = {
    nodeType: 9,
    querySelectorAll: (sel) => (sel === "*" ? rootChildren : [])
  };

  return { document, target, shadowBtn, textEl, regexEl, nodes };
}

(async () => {
  // 1. Predicate _fastQuery metadata (non-enumerable) + byText / byClass / byAttr (string & RegExp) + open shadow root
  const { document, shadowBtn, textEl, regexEl } = buildVmDom(5);
  const context = vm.createContext({ document });
  const calls = [];
  const released = [];
  const byObjectId = new Map();
  let objSeq = 1;

  // Closed shadow root node only visible via DOM.getDocument
  const closedChild = {
    nodeType: 1,
    localName: "button",
    backendNodeId: 9999,
    attributes: ["data-e2e", "closed-btn"],
    children: [{ nodeType: 3, nodeValue: "隐藏阴影" }]
  };
  const cdpTree = {
    nodeType: 9,
    backendNodeId: 1,
    children: [
      {
        nodeType: 1,
        localName: "div",
        backendNodeId: 2,
        shadowRoots: [{ nodeType: 11, backendNodeId: 3, children: [closedChild] }]
      }
    ]
  };

  const browser = {
    send: async (method, params = {}) => {
      calls.push(method);
      if (method === "Runtime.evaluate") {
        const val = vm.runInContext(params.expression, context);
        if (!params.returnByValue) {
          if (!val) return { result: { type: "object", subtype: "null", value: null } };
          const objectId = `obj-${objSeq++}`;
          byObjectId.set(objectId, val);
          return { result: { type: "object", objectId } };
        }
        return { result: { value: val } };
      }
      if (method === "DOM.describeNode") {
        const el = byObjectId.get(params.objectId);
        return { node: { nodeType: 1, localName: el.localName, backendNodeId: el.backendNodeId, attributes: el.attributes } };
      }
      if (method === "Runtime.releaseObject") {
        released.push(params.objectId);
        byObjectId.delete(params.objectId);
        return {};
      }
      if (method === "DOM.getDocument") return { root: cdpTree };
      if (method === "DOM.getBoxModel") {
        return { model: { width: 80, height: 24, border: [10, 10, 90, 10, 90, 34, 10, 34] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "type-obj-1" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: undefined } };
      return {};
    }
  };

  const page = pageFor(browser, "sess-1");

  const pText = page.byText("取消");
  const pClass = page.byClass("primary");
  const pAttrStr = page.byAttr("data-key", "video-card");
  const pAttrRe = page.byAttr("href", /\/video\/\d+/);
  assert.equal(Object.keys(pText).includes("_fastQuery"), false, "_fastQuery is non-enumerable");
  assert.equal(pText._fastQuery.kind, "text");
  assert.equal(pClass._fastQuery.kind, "class");
  assert.equal(pAttrStr._fastQuery.kind, "attr");
  assert.equal(pAttrRe._fastQuery.kind, "attr");

  const hitText = await page.find(pText);
  assert.equal(hitText.backendNodeId, textEl.backendNodeId, "byText matches via findInJs");
  const hitShadow = await page.find(pClass);
  assert.equal(hitShadow.backendNodeId, shadowBtn.backendNodeId, "byClass traverses open shadowRoot in V8");
  const hitAttrStr = await page.find(pAttrStr);
  assert.equal(hitAttrStr.backendNodeId, regexEl.backendNodeId, "byAttr(string) matches via findInJs");
  const hitAttrRe = await page.find(pAttrRe);
  assert.equal(hitAttrRe.backendNodeId, regexEl.backendNodeId, "byAttr(RegExp) matches via findInJs");
  assert.equal(released.length, 4, "findInJs releases every Runtime objectId");
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 0, "fast queries never call DOM.getDocument on hit");

  // Direct findInJs miss returns null
  assert.equal(await page.findInJs("null"), null, "findInJs returns null when expression evaluates to null");

  // 2. Closed shadow root fallback via DOM.getDocument
  const closedHit = await page.find(page.byText("隐藏阴影"));
  assert.equal(closedHit.backendNodeId, 9999, "closed shadow root falls back to DOM.getDocument");
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 1);

  // 3. 80ms treeCache + mutation invalidation on click / type / navigate
  await page.find(page.byText("不存在"));
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 1, "treeCache reuses DOM tree within 80ms");

  await page.click({ backendNodeId: 9999 });
  await page.find(page.byText("不存在"));
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 2, "click invalidates treeCache");

  await page.type({ backendNodeId: 9999 }, "hi");
  await page.find(page.byText("不存在"));
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 3, "type invalidates treeCache");

  await page.navigate("https://example.com");
  await page.find(page.byText("不存在"));
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 4, "navigate invalidates treeCache");

  await sleep(90);
  await page.find(page.byText("不存在"));
  assert.equal(calls.filter((m) => m === "DOM.getDocument").length, 5, "treeCache expires after 80ms");

  // 4. 2,000-node DOM benchmark: tree() + box() walk vs V8 findInJs
  const bench = buildVmDom(2000);
  const benchCtx = vm.createContext({ document: bench.document });
  const benchTreeNodes = bench.nodes.map((n) => ({
    nodeType: 1,
    localName: n.localName,
    backendNodeId: n.backendNodeId,
    attributes: n.attributes,
    children: n.childNodes
  }));
  const benchRoot = { nodeType: 9, backendNodeId: 0, children: benchTreeNodes };
  const benchObjMap = new Map();
  let benchSeq = 1;
  // Simulate 0.05ms per CDP round-trip so 2,000 DOM.getBoxModel calls vs 1 Runtime.evaluate reflect real IPC scaling.
  const cdpHop = () => new Promise((r) => setImmediate(r));
  const benchBrowser = {
    send: async (method, params = {}) => {
      await cdpHop();
      if (method === "DOM.getDocument") return { root: benchRoot };
      if (method === "DOM.getBoxModel") return { model: { width: 100, height: 30, border: [0, 0, 100, 0, 100, 30, 0, 30] } };
      if (method === "Runtime.evaluate") {
        const el = vm.runInContext(params.expression, benchCtx);
        if (!el) return { result: { subtype: "null", value: null } };
        const objectId = `b-${benchSeq++}`;
        benchObjMap.set(objectId, el);
        return { result: { type: "object", objectId } };
      }
      if (method === "DOM.describeNode") {
        const el = benchObjMap.get(params.objectId);
        return { node: { nodeType: 1, localName: el.localName, backendNodeId: el.backendNodeId, attributes: el.attributes } };
      }
      if (method === "Runtime.releaseObject") {
        benchObjMap.delete(params.objectId);
        return {};
      }
      return {};
    }
  };
  const benchPage = pageFor(benchBrowser, "bench");

  // Legacy path: tree() + linear predicate + visible() for a non-matching or end-of-tree element
  const t0 = performance.now();
  const view = await benchPage.tree();
  let legacyHit = null;
  for (const node of view.nodes) {
    if (node.nodeType === 1 && (await benchPage.visible(node)) && node.backendNodeId === bench.target.backendNodeId) {
      legacyHit = node;
      break;
    }
  }
  const legacyMs = performance.now() - t0;
  assert.equal(legacyHit.backendNodeId, bench.target.backendNodeId);

  const t1 = performance.now();
  const fastHit = await benchPage.find(benchPage.byAttr("data-e2e", "target-2000"));
  const fastMs = performance.now() - t1;
  assert.equal(fastHit.backendNodeId, bench.target.backendNodeId);

  const speedup = legacyMs / Math.max(fastMs, 0.001);
  assert.ok(speedup > 10, `expected findInJs to be >10x faster than 2000-node tree()+box(), got ${speedup.toFixed(1)}x`);
  console.log(`social-page self-check passed: 2000-node benchmark legacy=${legacyMs.toFixed(2)}ms vs findInJs=${fastMs.toFixed(2)}ms (${speedup.toFixed(1)}x faster)`);
})().catch((error) => { console.error(error); process.exit(1); });
