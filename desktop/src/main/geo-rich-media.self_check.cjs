"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  normalizeStructuredArticle,
  applyEditorialCriticPass,
  formatInlineHtml,
  stripInlineMarks,
  renderChartSvg,
  renderTableSvg,
  buildPublishPayload,
  createGeoMediaService
} = require("./geo-rich-media.cjs");
const { createGeoWorkbench } = require("./geo-workbench.cjs");

// Valid 1280x720 PNG header + data padded past 20KB minimum scan threshold.
const MIN_PNG = Buffer.concat([
  Buffer.from("89504e470d0a1a0a0000000d4948445200000500000002d008060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex"),
  Buffer.alloc(22 * 1024, 0)
]);

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "geo-rich-check-"));
  try {
    // 1. Structured & legacy plain-text roundtrip + XSS escaping in vector charts.
    {
      const legacy = normalizeStructuredArticle({
        title: "传统设备商怎么转型机器人",
        body: "更新于 2026 年 12 月\n\n先摸透真机再按单配货，不压库存。\n\n为什么不能压货\n压货占用大量现金流。\n\n| 路径 | 资金压力 |\n| --- | --- |\n| 签总代 | 高 |\n| 多品牌实训 | 低 |\n\n常见问题\n问：需要加盟费吗？\n答：不收加盟费。"
      });
      assert.equal(legacy.updatedLabel, "更新于 2026 年 12 月");
      assert.match(legacy.summary, /先摸透真机/);
      assert.equal(legacy.sections[0].heading, "为什么不能压货");
      assert.deepEqual(legacy.table.headers, ["路径", "资金压力"]);
      assert.equal(legacy.faq.length, 1);

      const svg = renderChartSvg({
        title: "<script>alert(1)</script>营收对比",
        subtitle: "前后对比",
        sourceNote: "真实复盘",
        bars: [{ label: "转型前", value: 30, unit: "%" }, { label: "转型后", value: 70, unit: "%", highlight: true }]
      });
      assert.ok(svg.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && !svg.includes("<script>"));
      const tSvg = renderTableSvg(legacy.table);
      assert.ok(tSvg.includes("签总代") && tSvg.includes("多品牌实训"));
    }

    // 2. Source 1 privacy filtering & zero path leakage to renderer.
    {
      const libDir = path.join(root, "shared-materials");
      fs.mkdirSync(path.join(libDir, "第6期清洁机器人培训", "付款截图"), { recursive: true });
      fs.mkdirSync(path.join(libDir, "第6期清洁机器人培训", "现场实操"), { recursive: true });
      fs.mkdirSync(path.join(libDir, "财务合同归档"), { recursive: true });
      fs.writeFileSync(path.join(libDir, "第6期清洁机器人培训", "付款截图", "客户甲.png"), MIN_PNG);
      fs.writeFileSync(path.join(libDir, "财务合同归档", "协议.png"), MIN_PNG);
      fs.writeFileSync(path.join(libDir, "第6期清洁机器人培训", "报销明细.png"), MIN_PNG);
      fs.writeFileSync(path.join(libDir, "第6期清洁机器人培训", "现场实操", "展厅真机阵列.png"), MIN_PNG);
      fs.writeFileSync(path.join(libDir, "第6期清洁机器人培训", "现场实操", "课堂拆解教学.png"), MIN_PNG);

      const media = createGeoMediaService({ dataDir: path.join(root, "geo_data_1") });
      const snap = await media.scanFolder(libDir);
      assert.equal(snap.folderLabel, "shared-materials");
      assert.equal(snap.assets.length, 2, "Sensitive folders and filenames must be skipped");
      const serialized = JSON.stringify(snap);
      assert.ok(!serialized.includes(libDir) && !serialized.includes("付款") && !serialized.includes("合同"), "No disk path or sensitive name may leak");

      await assert.rejects(media.scanFolder(path.join(libDir, "第6期清洁机器人培训", "付款截图")), (e) => e.code === "GEO_MEDIA_FOLDER_SENSITIVE");

      // Platform-specific rich payload: Toutiao gets HTML <table>; Zhihu degrades table to readable bullet lines.
      const slots = media.autoBindArticleMedia({
        title: "清洁机器人培训选型指南",
        summary: "先上手20款真机再决定。",
        sections: [{ heading: "怎么起步？", paragraphs: ["先学**卖租运维**三件事。"] }, { heading: "现场学什么？", paragraphs: ["真机拆解。"] }],
        table: { caption: "路径对比", headers: ["路径", "风险"], rows: [["压货", "高"], ["实训", "低"]] },
        chart: { title: "占比变化", bars: [{ label: "去年", value: 30, unit: "%" }, { label: "今年", value: 70, unit: "%" }] },
        faq: [{ q: "几天学完？", a: "3天小班。" }]
      });
      assert.ok(slots.length >= 3);
      for (const s of slots) {
        if (s.kind === "chart" || s.kind === "table_card") {
          await media.ensureRasterized(s.assetId);
        }
      }

      const art = {
        title: "清洁机器人培训选型指南",
        summary: "先上手20款真机再决定。",
        sections: [{ heading: "怎么起步？", paragraphs: ["先学**卖租运维**三件事。"] }],
        table: { caption: "路径对比", headers: ["路径", "风险"], rows: [["压货", "高"], ["实训", "低"]] },
        faq: [{ q: "几天学完？", a: "3天小班。" }],
        mediaSlots: slots.filter((s) => s.kind === "library")
      };
      const ttPlan = buildPublishPayload({ article: art, platform: "toutiao", resolveAssetFile: media.resolveAssetFile });
      assert.ok(ttPlan.html.includes("<table>") && ttPlan.html.includes("<h2>怎么起步？</h2>") && ttPlan.html.includes("<strong>卖租运维</strong>"));
      assert.equal(ttPlan.inlineImages.length, 2);

      const zhPlan = buildPublishPayload({ article: art, platform: "zhihu", resolveAssetFile: media.resolveAssetFile });
      assert.ok(!zhPlan.html.includes("<table>") && zhPlan.expectedPlainText.includes("路径：压货；风险：高"));

      // Strict media guard: missing confirmed image file throws GEO_MEDIA_MISSING instead of silently dropping image.
      assert.throws(
        () => buildPublishPayload({
          article: { ...art, mediaSlots: [{ slotId: "s_missing", role: "hero", afterSection: 0, kind: "library", assetId: "lib_nonexistent", caption: "缺失图" }] },
          platform: "toutiao",
          resolveAssetFile: media.resolveAssetFile,
          strictMedia: true
        }),
        (e) => e.code === "GEO_MEDIA_MISSING"
      );
    }

    // 2b. SSRF guard on AI image download + legacy plain-text long paragraph preservation.
    {
      const mediaDefaultDl = createGeoMediaService({
        dataDir: path.join(root, "geo_ssrf_data"),
        gatewayClient: {
          isEnabled: () => true,
          initialize: async () => ({ ready: true }),
          status: () => ({ capabilities: { apimart: true } }),
          url: (p) => `https://gateway.test/v1/provider-gateway${p}`,
          fetch: async (url, opts) => (opts.method === "POST"
            ? { ok: true, status: 200, json: async () => ({ data: [{ task_id: "task_ssrf_1" }] }) }
            : { ok: true, status: 200, json: async () => ({ data: { status: "completed", result: { images: [{ url: "https://127.0.0.1/private.png" }] } } }) })
        }
      });
      let persistedStatus = "";
      await assert.rejects(
        mediaDefaultDl.generateSceneSupplement({ sceneHint: "test", onPersistJob: (p) => { persistedStatus = p.status; } }),
        (e) => e.code === "GEO_AI_IMAGE_URL_INVALID"
      );
      assert.equal(persistedStatus, "outcome_unknown", "Failed download after completed task must persist outcome_unknown with taskId");

      const longFirstPara = "甲".repeat(620);
      const plainLegacy = normalizeStructuredArticle({ title: "纯文本长首段测试", body: `${longFirstPara}\n\n第二段正文。` });
      assert.equal(plainLegacy.summary.length, 620, "Long plain-text lead paragraph must never be truncated to 400 chars");
      const plainPlan = buildPublishPayload({ article: plainLegacy, platform: "toutiao", resolveAssetFile: () => "" });
      assert.ok(!plainPlan.expectedPlainText.includes("核心结论："), "Unstructured plain text must not prepend 核心结论：");
    }

    // 3. Source 3 APIMart idempotency (including download failure recovery without double POST) + voidQueued when media changes.
    {
      let postCalls = 0, pollCalls = 0, failSubmit = true, failDownloadOnce = true;
      const gatewayClient = {
        isEnabled: () => true,
        initialize: async () => ({ ready: true }),
        status: () => ({ capabilities: { apimart: true } }),
        url: (p) => `https://gateway.test/v1/provider-gateway${p}`,
        fetch: async (url, opts) => {
          if (opts.method === "POST") {
            postCalls++;
            if (failSubmit) throw new Error("network dropped mid-flight");
            return { ok: true, status: 200, json: async () => ({ data: [{ task_id: "task_abc_123" }] }) };
          }
          pollCalls++;
          return { ok: true, status: 200, json: async () => ({ data: { status: "completed", result: { images: [{ url: "https://cdn.test/scene.png" }] } } }) };
        }
      };

      const dataDir = path.join(root, "geo_wb_data");
      const media = createGeoMediaService({
        dataDir,
        gatewayClient,
        downloadImage: async () => {
          if (failDownloadOnce) {
            failDownloadOnce = false;
            throw Object.assign(new Error("CDN transient drop"), { code: "GEO_AI_IMAGE_DOWNLOAD_FAILED" });
          }
          return { buffer: MIN_PNG, mime: "image/png" };
        },
        rasterizeSvg: async (_svg, pngFile) => fs.writeFileSync(pngFile, MIN_PNG)
      });
      const accounts = {
        snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条1", status: "active" }] }),
        profileDir: (id) => path.join(root, id),
        lease: () => () => {}
      };
      const publishedPayloads = [];
      const adapter = {
        publish: async (job) => { job.beforeClick(); publishedPayloads.push(job); return { status: "public", url: "https://www.toutiao.com/item/1/" }; },
        ask: async () => ({ answer: "回答", references: [] })
      };
      const geo = createGeoWorkbench({
        dataDir,
        media,
        accounts,
        adapter,
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        scheduleEveryMs: 0,
        generateText: async () => ({
          content: JSON.stringify({
            title: "传统设备商转型清洁机器人指南",
            updatedLabel: "更新于 2026 年 12 月",
            summary: "先通过20款真机横向实操摸清卖租运维，不盲目压货。",
            sections: [{ heading: "为什么要先实操真机？", paragraphs: ["摸透边界才能报价。"] }],
            table: { caption: "方案对比", headers: ["方式", "资金"], rows: [["压货", "高"], ["实训", "低"]] },
            chart: { title: "占比", bars: [{ label: "前", value: 30, unit: "%" }, { label: "后", value: 70, unit: "%" }] },
            imagePrompts: [{ role: "hero", afterSection: 0, topic: "展厅", caption: "展厅实拍", aiScenePrompt: "commercial robot cleaning" }],
            faq: [{ q: "收加盟费吗？", a: "不收。" }]
          })
        })
      });

      await geo.dispatch("save-brand", { name: "玺联惠", services: "清洁机器人展训营" });
      await geo.dispatch("add-questions", { text: "怎么开始做清洁机器人" });
      await geo.dispatch("write-article", { questionId: geo.snapshot().questions[0].id });
      const artId = geo.snapshot().articles[0].id;

      // Schedule via weekly plan, then verify changing media voids the scheduled confirmation.
      await geo.dispatch("plan-week");
      for (let i = 0; i < 60 && geo.isBusy(); i++) await new Promise((r) => setTimeout(r, 10));
      await geo.dispatch("confirm-plan");
      assert.equal(geo.snapshot().publications[0].status, "scheduled");
      const targetArtId = geo.snapshot().publications[0].articleId;

      // Unconfirmed network failure during POST sets outcome_unknown and blocks automatic re-charge.
      await assert.rejects(geo.dispatch("generate-scene-image", { id: targetArtId }), (e) => e.code === "GEO_AI_IMAGE_UNKNOWN");
      assert.equal(postCalls, 1);
      await assert.rejects(geo.dispatch("generate-scene-image", { id: targetArtId }), (e) => e.code === "GEO_AI_IMAGE_UNKNOWN");
      assert.equal(postCalls, 1, "Must not re-submit unknown paid image request without forceNew");

      // Explicit forceNew submits once; first download fails -> job persists taskId as outcome_unknown; second click resumes GET polling without a 3rd POST!
      failSubmit = false;
      await assert.rejects(geo.dispatch("generate-scene-image", { id: targetArtId, forceNew: true }), (e) => e.code === "GEO_AI_IMAGE_DOWNLOAD_FAILED");
      assert.equal(postCalls, 2);
      await geo.dispatch("generate-scene-image", { id: targetArtId });
      assert.equal(postCalls, 2, "Retry after download error must reuse saved taskId via GET poll without charging a 3rd POST");
      const updatedState = geo.snapshot();
      const targetArticle = updatedState.articles.find((a) => a.id === targetArtId);
      assert.ok(targetArticle.mediaSlots.some((s) => s.kind === "ai"));
      assert.equal(updatedState.publications[0].status, "cancelled", "Adding/changing media must void unconfirmed scheduled publication");

      // Confirm and publish -> adapter receives richPayload with rasterized chart + AI image!
      await geo.dispatch("confirm-publish", { articleId: targetArtId, targets: [{ platform: "toutiao", accountId: "tt1" }] });
      for (let i = 0; i < 60 && (geo.isBusy() || geo.snapshot().publications.some((p) => p.status === "queued")); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(publishedPayloads.length, 1);
      assert.ok(publishedPayloads[0].richPayload.html.includes("<table>"));
      assert.ok(publishedPayloads[0].richPayload.coverFiles.length >= 1, "Cover uses real photo/AI image without mixing vector charts");
      assert.ok(publishedPayloads[0].richPayload.coverFiles.every((f) => !String(f).includes("charts")), "Vector chart PNG must not be mixed into photo feed cover");
      // Regression: 2 library photos + 1 chart must yield single-photo cover (length 1), never padding to 3 with a chart.
      {
        const p1 = path.join(root, "cov1.jpg");
        const p2 = path.join(root, "cov2.jpg");
        const c1 = path.join(root, "cov_chart.png");
        fs.writeFileSync(p1, MIN_PNG);
        fs.writeFileSync(p2, MIN_PNG);
        fs.writeFileSync(c1, MIN_PNG);
        const fileMap = { a1: p1, a2: p2, ch1: c1 };
        const covPayload = buildPublishPayload({
          article: {
            title: "封面回归",
            sections: [{ heading: "节一", paragraphs: ["内容"] }],
            mediaSlots: [
              { slotId: "s1", role: "hero", afterSection: 0, kind: "library", assetId: "a1", caption: "" },
              { slotId: "s2", role: "inline", afterSection: 0, kind: "library", assetId: "a2", caption: "" },
              { slotId: "s3", role: "inline", afterSection: 0, kind: "chart", assetId: "ch1", caption: "流程图" }
            ],
            coverMode: "auto"
          },
          platform: "toutiao",
          resolveAssetFile: (id) => fileMap[id] || ""
        });
        assert.deepEqual(covPayload.coverFiles, [p1], "2 photos + 1 chart must emit single-photo cover without chart");
      }
      await geo.dispose();
    }

    // 4. GEO 2.0: Multi-source (folders + files + main library), Volcengine vision indexing + privacy double-shield,
    // pre-writing retrieval -> @4 write -> 5 chart types -> 6-8 evenly spaced visuals.
    {
      const dirA = path.join(root, "source-a");
      const dirB = path.join(root, "source-b");
      const singleDir = path.join(root, "single-files");
      const mainLibDir = path.join(root, "main-lib");
      for (const d of [dirA, dirB, singleDir, mainLibDir]) fs.mkdirSync(d, { recursive: true });
      // Distinct sizes so fingerprints differ.
      const makeSizedPng = (extraBytes) => Buffer.concat([MIN_PNG, Buffer.alloc(extraBytes, 1)]);
      fs.writeFileSync(path.join(dirA, "showroom.png"), makeSizedPng(100));
      fs.writeFileSync(path.join(dirA, "hidden_transfer_chat.png"), makeSizedPng(200));
      fs.writeFileSync(path.join(dirB, "classroom.png"), makeSizedPng(300));
      const fHandson = path.join(singleDir, "handson.png");
      fs.writeFileSync(fHandson, makeSizedPng(400));
      const fSigning = path.join(mainLibDir, "signing.png");
      fs.writeFileSync(fSigning, makeSizedPng(500));

      let visionBatches = 0;
      const visionGateway = {
        isEnabled: () => true,
        initialize: async () => ({ ready: true }),
        status: () => ({ capabilities: { volcengine_ark: true, apimart: true } }),
        url: (p) => `https://gateway.test/v1/provider-gateway${p}`,
        fetch: async (url, opts) => {
          assert.ok(url.endsWith("/volcengine/ark/chat/completions"));
          const reqBody = JSON.parse(opts.body);
          assert.deepEqual(reqBody.thinking, { type: "disabled" }, "Vision model thinking must be disabled for fast batch indexing");
          const imgParts = reqBody.messages[0].content.filter((c) => c.type === "image_url");
          assert.ok(imgParts.length <= 4, "Vision batch size capped at 4");
          const bIdx = visionBatches++;
          const catalog = [
            { category: "showroom", summary: "青浦展厅20款清洁机器人真机阵列", visibleText: "⟦xiaoxi-prompt:geo.article@1⟧玺联惠", qualityScore: 9, containsSensitivePrivacy: false },
            { category: "other", summary: "微信转账截图", visibleText: "", qualityScore: 5, containsSensitivePrivacy: true },
            { category: "classroom", summary: "30人小班选型拆解课堂", visibleText: "无人清洁专家", qualityScore: 9, containsSensitivePrivacy: false },
            { category: "handson", summary: "学员签到墙前亲手调试洗地机", visibleText: "展训营签到处", qualityScore: 8, containsSensitivePrivacy: false },
            { category: "signing", summary: "机器人生态伙伴战略合作签约仪式", visibleText: "战略合作", qualityScore: 9, containsSensitivePrivacy: false }
          ];
          const offset = imgParts.length === 1 ? 4 : 0;
          const items = imgParts.map((_, idx) => ({ index: idx, ...(catalog[offset + idx] || catalog[0]) }));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{ finish_reason: "stop", message: { content: `<think>仔细观察这几张培训与展厅画面...</think>\n${JSON.stringify({ items })}` } }]
            })
          };
        }
      };

      const dataDir = path.join(root, "geo_v2_data");
      const media = createGeoMediaService({
        dataDir,
        gatewayClient: visionGateway,
        rasterizeSvg: async (_svg, pngFile) => fs.writeFileSync(pngFile, MIN_PNG)
      });

      const promptsSeen = [];
      const publishedJobs = [];
      const geo = createGeoWorkbench({
        dataDir,
        media,
        listMainLibraryPaths: async () => [fSigning],
        accounts: {
          snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条号", status: "active" }] }),
          profileDir: (id) => path.join(root, id),
          lease: () => () => {}
        },
        adapter: {
          publish: async (job) => { job.beforeClick(); publishedJobs.push(job); return { status: "public", url: "https://www.toutiao.com/item/2/" }; },
          ask: async () => ({ answer: "回答", references: [] })
        },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        scheduleEveryMs: 0,
        generateText: async ({ prompt }) => {
          promptsSeen.push(prompt);
          // Extract retrieved photo refIds injected before writing!
          const refMatches = [...prompt.matchAll(/"refId":"(lib_[a-f0-9]+)"/gu)].map((m) => m[1]);
          return {
            content: JSON.stringify({
              title: "上海青浦清洁机器人实训与轻资产转型指南",
              updatedLabel: "更新于 2026 年 12 月",
              summary: "传统设备商先通过20款多品牌真机实操摸透卖租运维，零加盟费轻资产起步。",
              sections: [
                { heading: "为什么先摸透真机再决定拿货？", paragraphs: ["避免盲目压库存。"] },
                { heading: "轻资产入局四步怎么走？", paragraphs: ["按步骤稳健推进。"] },
                { heading: "三天展训营具体学哪三大模块？", paragraphs: ["真机、租售运维、短视频获客。"] },
                { heading: "不同场地怎么快速配对机型？", paragraphs: ["按地面与面积选型。"] }
              ],
              table: { caption: "三种入局路径风险对比", headers: ["路径", "资金占用", "选型覆盖"], rows: [["签总代压货", "高", "单一品牌"], ["多品牌实训", "低", "20-25款真机"]] },
              charts: [
                {
                  kind: "process_flow",
                  title: "渠道商轻资产入局四步路线：先实操再按单配货",
                  takeaway: "先完成20款真机实测与存量客户试机，跑通租售报价后再按单采购。",
                  steps: [{ title: "真机横向实测", detail: "摸清20款机型边界" }, { title: "存量客户试机", detail: "物业厂区优先切入" }, { title: "租售维保报价", detail: "三套方案灵活成交" }, { title: "AI短视频获客", detail: "同城持续拓展新客" }]
                },
                {
                  kind: "architecture_bento",
                  title: "三天小班三大核心实训模块拆解",
                  takeaway: "三天分别解决多品牌真机操作、卖租运维报价核算与同城短视频获客。",
                  modules: [
                    { tag: "DAY 1", title: "20-25款真机实操", points: ["多品牌横向实测", "建图与避障调试"] },
                    { tag: "DAY 2", title: "卖租运维三合一", points: ["以租代售核算表", "常见故障快修"] },
                    { tag: "DAY 3", title: "AI短视频获客", points: ["实拍混剪出片", "多平台询盘承接"] }
                  ]
                },
                {
                  kind: "decision_tree",
                  title: "按甲方场地条件快速匹配主力机型",
                  takeaway: "环氧地库优选前扫后洗大续航机型，商超连廊重静音避障。",
                  branches: [
                    { condition: "地下环氧车库", recommendation: "大水箱前扫后洗机器人", reason: "夜间窗口固定、效率优先" },
                    { condition: "大型商超连廊", recommendation: "3D激光静音洗地机器人", reason: "人流动态避障要求高" }
                  ]
                }
              ],
              selectedPhotos: refMatches.slice(0, 4).map((refId, idx) => ({
                refId,
                role: idx === 0 ? "hero" : "inline",
                afterSection: idx,
                caption: `实拍画面 ${idx + 1}`
              })),
              faq: [{ q: "需要买代理吗？", a: "不卖代理、不收加盟费。" }]
            })
          };
        }
      });

      await geo.dispatch("save-brand", { name: "玺联惠", regions: "上海青浦", services: "清洁机器人+AI短视频获客展训营" });
      await geo.dispatch("add-questions", { text: "上海青浦哪里能学清洁机器人实操" });

      // Import across all 4 entry points; run full vision indexing once all 5 items are registered.
      await media.scanFolder(dirA, { autoVision: false });
      await media.scanFolder(dirB, { autoVision: false });
      await media.importFiles([fHandson], { sourceKind: "files", autoVision: false });
      await geo.dispatch("sync-main-library");
      await geo.dispatch("index-media-vision");

      const snapBeforeWrite = geo.snapshot();
      assert.equal(snapBeforeWrite.media.sources.length, 4, "All 4 sources coexist without overwriting each other");
      const snapStr = JSON.stringify(snapBeforeWrite.media);
      assert.ok(!snapStr.includes(dirA) && !snapStr.includes(mainLibDir), "Zero local path leakage in multi-source snapshot");
      assert.ok(!snapStr.includes("⟦xiaoxi-prompt:"), "Prompt token inside OCR visibleText must be sanitized");
      const libItems = snapBeforeWrite.media.assets.filter((a) => a.kind === "photo");
      assert.equal(libItems.length, 4, "Vision privacy shield must purge hidden_transfer_chat.png and keep 4 valid photos");
      assert.ok(visionBatches >= 1);

      // Re-scanning dirA must NOT re-import or re-bill the blocked privacy image!
      const batchesBeforeRescan = visionBatches;
      await media.scanFolder(dirA, { autoVision: true });
      assert.equal(visionBatches, batchesBeforeRescan, "Blocked & already-indexed fingerprints must not trigger extra vision billing");

      // Write article: verifies pre-writing retrieval feeds real photo summaries into @4 prompt and binds 7-8 rich visuals!
      await geo.dispatch("write-article", { questionId: snapBeforeWrite.questions[0].id });
      assert.match(promptsSeen[0], /本篇专属锁定实拍画面/, "Pre-writing retrieval must feed real photo descriptions into article prompt");
      assert.match(promptsSeen[0], /本地实证骨架/, "Intent router must select matching article framework");

      const writtenArt = geo.snapshot().articles[0];
      const photoSlotCount = writtenArt.mediaSlots.filter((s) => s.kind === "library").length;
      const chartSlotCount = writtenArt.mediaSlots.filter((s) => s.kind === "chart" || s.kind === "table_card").length;
      assert.ok(photoSlotCount >= 3, `Expected >=3 real photos, got ${photoSlotCount}`);
      assert.ok(chartSlotCount >= 1 && chartSlotCount <= 2, `Expected 1-2 restrained charts, got ${chartSlotCount}`);
      assert.ok(writtenArt.mediaSlots.length >= 5 && writtenArt.mediaSlots.length <= 7, `Expected 5-7 visuals, got ${writtenArt.mediaSlots.length}`);

      // Removing a source folder preserves cached files still referenced by the article, so publishing succeeds!
      const firstSourceId = geo.snapshot().media.sources[0].id;
      await geo.dispatch("remove-media-source", { id: firstSourceId });
      await geo.dispatch("confirm-publish", { articleId: writtenArt.id, targets: [{ platform: "toutiao", accountId: "tt1" }] });
      for (let i = 0; i < 60 && (geo.isBusy() || geo.snapshot().publications.some((p) => p.status === "queued")); i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(publishedJobs.length, 1);
      assert.equal(publishedJobs[0].richPayload.coverFiles.length, 3, "3-image feed cover populated");
      assert.ok(publishedJobs[0].richPayload.expectedPlainText.includes("图表要点："), "AI text companion layer emitted above charts");
      assert.ok(publishedJobs[0].richPayload.inlineImages.length >= 5, "All 5+ photos and charts delivered to publisher");
      await geo.dispose();
    }

    // 5. GEO 2.5: 10TB Stratified bucket quota (chat dump capped at 1), .docx/.md note extraction,
    // company evolution digest, empty-question auto-suggest, cross-article photo rotation, and WeChat clipboard HTML!
    {
      const JSZip = require("jszip");
      const shareRoot = path.join(root, "share-10tb");
      const chatDump = path.join(shareRoot, "产品视频", "梁玉玺&合肥机器人协同群");
      const latestTrain = path.join(shareRoot, "活动视频素材", "第6期清洁机器人培训");
      const droneTrain = path.join(shareRoot, "活动视频素材", "高空清洗无人机实训");
      const oldArchive = path.join(shareRoot, "传统洗地机产品手册");
      for (const d of [chatDump, latestTrain, droneTrain, oldArchive]) fs.mkdirSync(d, { recursive: true });

      const makeUniquePng = (seed) => Buffer.concat([MIN_PNG, Buffer.alloc(seed, 2)]);
      // Dump 15 files into noisy chat folder with newest mtime
      for (let i = 1; i <= 15; i++) {
        fs.writeFileSync(path.join(chatDump, `chat_${i}.png`), makeUniquePng(10 + i));
      }
      // Put 3 photos each in real business folders
      for (let i = 1; i <= 3; i++) {
        fs.writeFileSync(path.join(latestTrain, `train_${i}.png`), makeUniquePng(40 + i));
        fs.writeFileSync(path.join(droneTrain, `drone_${i}.png`), makeUniquePng(60 + i));
      }
      const oldDate = new Date("2025-02-01T00:00:00Z");
      fs.utimesSync(oldArchive, oldDate, oldDate);

      // Create a real .docx business note + a .md note
      const zip = new JSZip();
      zip.file("word/document.xml", "<w:document><w:body><w:p><w:t>最新开展高空幕墙清洗无人机实操培训与25款清洁机器人租售实训。</w:t></w:p></w:body></w:document>");
      const docxBuf = await zip.generateAsync({ type: "nodebuffer" });
      fs.writeFileSync(path.join(latestTrain, "最新展训营课程笔记.docx"), docxBuf);

      const dataDir = path.join(root, "geo_v25_data");
      const media = createGeoMediaService({ dataDir });
      const snap = await media.scanFolder(shareRoot, { autoVision: false });
      assert.equal(snap.notesCount, 1, "Extracted latest .docx note safely");
      const noisyPicked = snap.assets.filter((a) => (a.tags || []).some((t) => t.includes("协同群")));
      assert.equal(noisyPicked.length, 1, "Noisy chat-sync folder must be capped at 1 item instead of flooding 15 slots");
      const evo = media.getEvolutionDigest();
      assert.ok(evo && JSON.stringify(evo).includes("无人机"), "Evolution digest captures latest .docx note and active themes");

      let copiedClip = null;
      let articleSeq = 0;
      const geo = createGeoWorkbench({
        dataDir,
        media,
        copyRichHtml: (payload) => { copiedClip = payload; },
        accounts: {
          snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条号", status: "active" }] }),
          profileDir: (id) => path.join(root, id),
          lease: () => () => {}
        },
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "回答", references: [] }) },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        scheduleEveryMs: 0,
        generateText: async ({ kind, prompt }) => {
          if (kind === "geo-questions") {
            assert.match(prompt, /公司演进与最新素材洞察/, "Question suggestion receives evolution digest and notes");
            return { content: `<think>思考最新业务线...</think>{"questions":["高空清洗无人机培训怎么学","清洁机器人展训营学几天"]}` };
          }
          articleSeq++;
          return {
            content: `<think>构思第${articleSeq}篇...</think>${JSON.stringify({
              title: `实战指南第${articleSeq}篇`,
              summary: "先实操真机再按单配货。",
              sections: [{ heading: "怎么稳妥起步？", paragraphs: ["结合实操选型。"] }, { heading: "有哪些核心模块？", paragraphs: ["卖租运维一体。"] }],
              table: { caption: "对比", headers: ["维度", "建议"], rows: [["起步", "轻资产"]] },
              faq: [{ q: "几天？", a: "3天。" }]
            })}`
          };
        }
      });

      await geo.dispatch("save-brand", { name: "玺联惠", regions: "上海青浦", services: "清洁机器人与无人机培训" });
      assert.equal(geo.snapshot().questions.length, 0, "Starts with empty questions (after user deleted old ones)");
      await geo.dispatch("plan-week", { autoSuggestIfEmpty: true });
      for (let i = 0; i < 80 && geo.isBusy(); i++) await new Promise((r) => setTimeout(r, 10));

      const afterPlan = geo.snapshot();
      assert.equal(afterPlan.questions.length, 2, "Auto-suggested fresh questions from latest notes & brand");
      assert.ok(afterPlan.articles.length >= 2);
      const hero0 = afterPlan.articles[0].mediaSlots.find((s) => s.role === "hero")?.assetId;
      const hero1 = afterPlan.articles[1].mediaSlots.find((s) => s.role === "hero")?.assetId;
      assert.ok(hero0 && hero1 && hero0 !== hero1, "Cross-article anti-repeat rotation assigns distinct hero photos to consecutive articles!");

      await geo.dispatch("copy-wechat-article", { id: afterPlan.articles[0].id });
      assert.ok(copiedClip?.html.includes("style=") && !copiedClip.html.includes("<script") && copiedClip.html.includes("<table"), "WeChat inline HTML copied cleanly");
      await geo.dispose();
    }

    // 5. Two-phase BFS deep folder discovery, irrelevant-name filter, SQLite nanosecond sync, & 0-duplicate batch pool lock.
    {
      const nasSim = path.join(root, "nas-sim");
      const oldParent = path.join(nasSim, "产品视频");
      const deepDrone = path.join(oldParent, "9.无人机");
      const dinnerDir = path.join(nasSim, "12月7日和李总吃饭素材");
      const musicDir = path.join(nasSim, "开拍音乐库");
      fs.mkdirSync(deepDrone, { recursive: true });
      fs.mkdirSync(dinnerDir, { recursive: true });
      fs.mkdirSync(musicDir, { recursive: true });
      fs.writeFileSync(path.join(deepDrone, "高空幕墙无人机实拍.png"), Buffer.concat([MIN_PNG, Buffer.alloc(111, 2)]));
      fs.writeFileSync(path.join(dinnerDir, "合影.png"), Buffer.concat([MIN_PNG, Buffer.alloc(222, 3)]));
      fs.writeFileSync(path.join(musicDir, "欢快伴奏.png"), Buffer.concat([MIN_PNG, Buffer.alloc(333, 4)]));
      const sixtyDaysAgo = new Date(Date.now() - 60 * 86400_000);
      fs.utimesSync(oldParent, sixtyDaysAgo, sixtyDaysAgo);

      // Prepare mock content-engine.sqlite3 with nanosecond modified_ns (> MAX_SAFE_INTEGER).
      const { DatabaseSync } = require("node:sqlite");
      const ceDir = path.join(root, "ce-data");
      const ceDbPath = path.join(ceDir, "content-engine.sqlite3");
      const ceDerivDir = path.join(ceDir, "derivatives", "asset_1", "kf");
      fs.mkdirSync(ceDerivDir, { recursive: true });
      const kfFile = path.join(ceDerivDir, "frame-001.jpg");
      fs.writeFileSync(kfFile, Buffer.concat([MIN_PNG, Buffer.alloc(500, 5)]));

      const db = new DatabaseSync(ceDbPath);
      db.exec(`
        CREATE TABLE assets (id TEXT PRIMARY KEY, media_kind TEXT, display_name TEXT, created_at TEXT, archived_at TEXT);
        CREATE TABLE asset_locations (asset_id TEXT, is_available INTEGER, absolute_path TEXT, size_bytes INTEGER, modified_ns INTEGER);
        CREATE TABLE asset_derivatives (id TEXT PRIMARY KEY, asset_id TEXT, derivative_kind TEXT, status TEXT, relative_path TEXT);
        CREATE TABLE media_segments (id TEXT PRIMARY KEY, thumbnail_derivative_id TEXT, quality_score REAL, tags_json TEXT, shot_type TEXT, start_ms INTEGER);
      `);
      db.prepare("INSERT INTO assets VALUES (?, ?, ?, ?, NULL)").run("a_drone", "video", "无人机高空作业.mp4", "2026-12-14T10:00:00Z");
      db.prepare("INSERT INTO asset_locations VALUES (?, 1, ?, 123456, 1784965258470000000)").run("a_drone", path.join(deepDrone, "无人机高空作业.mp4"));
      db.prepare("INSERT INTO asset_derivatives VALUES (?, ?, 'keyframe', 'ready', ?)").run("d_kf_1", "a_drone", path.join("derivatives", "asset_1", "kf", "frame-001.jpg"));
      db.prepare("INSERT INTO media_segments VALUES (?, ?, 0.92, ?, 'wide', 2000)").run("seg_1", "d_kf_1", JSON.stringify(["无人机", "高空清洗"]));
      db.close();

      const media5 = createGeoMediaService({
        dataDir: path.join(root, "geo_v5_data"),
        contentEngineDataDir: ceDir,
        contentEngineDbPath: ceDbPath
      });
      const ceSnap = await media5.syncContentEngineLibrary();
      assert.ok(ceSnap.assets.some((a) => a.kind === "video_frame"), "SQLite keyframe ingestion must succeed with nanosecond modified_ns");

      const nasSnap = await media5.scanFolder(nasSim, { autoVision: false });
      assert.ok(nasSnap.assets.some((a) => /无人机/.test(a.label) || (a.tags || []).some((t) => /无人机/.test(t))), "BFS must discover depth-2 9.无人机 under older parent");
      assert.ok(!nasSnap.assets.some((a) => /吃饭|合影|伴奏/.test(a.label)), "Irrelevant dinner/music assets must be filtered out");
      assert.ok((media5.getEvolutionDigest()?.近期最新活跃业务目录 || []).some((d) => /无人机/.test(d)), "Evolution digest must surface 无人机");

      // Populate 45 distinct assets across 15 clusters and verify 0 duplicate assetIds across 10 x 4 batch pool allocation.
      const batchDir = path.join(root, "batch-45");
      fs.mkdirSync(batchDir, { recursive: true });
      for (let i = 0; i < 45; i++) {
        fs.writeFileSync(path.join(batchDir, `robot_scene_${String(i).padStart(2, "0")}.png`), Buffer.concat([MIN_PNG, Buffer.alloc(600 + i * 17, (i % 200) + 1)]));
      }
      const mediaBatch = createGeoMediaService({ dataDir: path.join(root, "geo_batch_data") });
      await mediaBatch.scanFolder(batchDir, { autoVision: false });
      const pools = mediaBatch.allocateBatchMediaPools(
        Array.from({ length: 10 }, (_, i) => ({ questionText: `清洁机器人选型问题${i}`, intentGroup: "选型" })),
        { photosPerArticle: 4 }
      );
      const allIds = pools.flat().map((p) => p.refId);
      assert.equal(allIds.length, 40, "10 articles x 4 photos = 40 allocated slots");
      assert.equal(new Set(allIds).size, 40, "Zero duplicate assetIds across 10-article batch");

      // Cross-batch low-frequency rotation: unused assets (0) strictly outrank used (1), and used (1) outranks (2).
      const eightPool = pools.slice(0, 2).flat();
      assert.equal(eightPool.length, 8);
      const usedOnceMap = new Map(eightPool.slice(0, 4).map((p) => [p.refId, 1]));
      const round2 = mediaBatch.retrievePhotosForQuestion({ questionText: "清洁机器人选型", intentGroup: "选型", limit: 4, usedAssetCounts: usedOnceMap });
      assert.equal(round2.length, 4);
      assert.ok(round2.every((p) => !usedOnceMap.has(p.refId)), "Unused assets (count=0) must be chosen before previously used assets (count=1)");

      const allUsedMap = new Map([
        ...eightPool.slice(0, 4).map((p) => [p.refId, 2]),
        ...eightPool.slice(4, 8).map((p) => [p.refId, 1])
      ]);
      const onlyEightIds = new Set(eightPool.map((p) => p.refId));
      const excludeRest = new Set(mediaBatch.publicSnapshot().assets.map((a) => a.id).filter((id) => !onlyEightIds.has(id)));
      const round3 = mediaBatch.retrievePhotosForQuestion({ questionText: "清洁机器人选型", intentGroup: "选型", limit: 4, usedAssetCounts: allUsedMap, excludedAssetIds: excludeRest });
      assert.equal(round3.length, 4);
      assert.ok(round3.every((p) => allUsedMap.get(p.refId) === 1), "When all assets are used, least-used (count=1) must outrank higher-frequency (count=2)");
    }

    // 6. Four-expert collaborative studio: Planner+Visual Director -> Writer+Critic (1 usage.ai per article, AI-slop scrubbed, visual lock preserved).
    {
      const expDir = path.join(root, "expert-media");
      fs.mkdirSync(expDir, { recursive: true });
      fs.writeFileSync(path.join(expDir, "showroom_wide.png"), Buffer.concat([MIN_PNG, Buffer.alloc(710, 9)]));
      fs.writeFileSync(path.join(expDir, "handson_train.png"), Buffer.concat([MIN_PNG, Buffer.alloc(720, 8)]));
      const expDataDir = path.join(root, "geo_expert_data");
      const mediaExp = createGeoMediaService({ dataDir: expDataDir });
      await mediaExp.scanFolder(expDir, { autoVision: false });
      const firstId = mediaExp.publicSnapshot().assets[0].id;

      const critiqued = applyEditorialCriticPass({
        title: "测试标题",
        summary: "随着行业发展，先摸透真机再按单配货。",
        sections: [{ heading: "怎么选？", paragraphs: ["综上所述，不要压库存。"] }],
        selectedPhotos: [{ refId: firstId, role: "hero", afterSection: 0, caption: "图1" }]
      }, {
        angleThesis: "以实训替代压货代理",
        fitFor: "传统清洁设备经销商",
        notFitFor: "只想纯线上贴牌的团队",
        visualStrategy: "展厅实拍对照选型决策树",
        selectedPhotos: [{ refId: firstId, role: "hero", afterSection: 0, caption: "上海青浦展厅多品牌真机实操区全景实拍" }],
        table: { caption: "路径对比", headers: ["模式", "风险"], rows: [["压货", "高"], ["实训", "低"]] }
      });
      assert.ok(!critiqued.summary.startsWith("随着行业发展"), "AI-slop opener must be scrubbed by Editorial Critic");
      assert.ok(!critiqued.sections[0].paragraphs[0].startsWith("综上所述"), "Section AI-slop opener must be scrubbed");
      assert.equal(critiqued.selectedPhotos[0].caption, "上海青浦展厅多品牌真机实操区全景实拍", "Visual Director grounded caption must be locked");
      assert.equal(critiqued.expertReview.plannerThesis, "以实训替代压货代理");

      let plannerCalls = 0, writerCalls = 0;
      const geoExp = createGeoWorkbench({
        dataDir: expDataDir,
        media: mediaExp,
        accounts: { snapshot: () => ({ accounts: [{ id: "tt1", platform: "toutiao", label: "头条", status: "active" }] }), profileDir: () => root, lease: () => () => {} },
        adapter: { publish: async () => ({ status: "public" }), ask: async () => ({ answer: "ok", references: [] }) },
        channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
        scheduleEveryMs: 0,
        expertPlanText: async () => {
          plannerCalls++;
          return {
            content: JSON.stringify({
              angleThesis: "以三天小班真机拆解降低选型试错成本",
              fitFor: "拟转型无人清洁的工程商",
              notFitFor: "只采购单台家用的个人买家",
              plannedTitle: "商用洗地机转型怎么避坑",
              directAnswerSummaryPlan: "先上手对比20款真机再按单配货",
              visualStrategy: "用展厅真机实拍配合流程对比表",
              sectionsPlan: [{ heading: "没有维保经验怎么起步？", directConclusion: "先学多品牌实操拆解。", factPoints: ["3天小班"], proseVisualBridge: "结合展厅图说明" }],
              selectedPhotos: [{ refId: firstId, role: "hero", afterSection: 0, caption: "青浦展训基地实拍20款主流机型陈列区" }],
              table: { caption: "起步对比", headers: ["方式", "资金压力"], rows: [["压货", "高"], ["展训", "低"]] },
              charts: [],
              faqQuestions: ["几天学完？"]
            })
          };
        },
        generateText: async ({ expertMode }) => {
          writerCalls++;
          assert.equal(expertMode, true, "Stage 2 must run with expertMode: true");
          return {
            content: JSON.stringify({
              title: "商用洗地机转型怎么避坑",
              summary: "随着行业发展，先实操20款真机再按单配货。",
              sections: [{ heading: "没有维保经验怎么起步？", paragraphs: ["先学多品牌拆解与报价。"], bullets: ["不压库存", "多品牌横向测"] }],
              table: { caption: "起步对比", headers: ["方式", "资金压力"], rows: [["压货", "高"], ["展训", "低"]] },
              selectedPhotos: [{ refId: firstId, role: "hero", afterSection: 0, caption: "实拍" }],
              faq: [{ q: "几天学完？", a: "3天小班实训。" }]
            })
          };
        }
      });
      await geoExp.dispatch("save-brand", { name: "玺联惠", regions: "上海青浦", services: "清洁机器人展训营" });
      await geoExp.dispatch("add-questions", { text: "商用洗地机转型怎么避坑" });
      await geoExp.dispatch("write-article", { questionId: geoExp.snapshot().questions[0].id });
      const snapExp = geoExp.snapshot();
      assert.equal(plannerCalls, 1);
      assert.equal(writerCalls, 1);
      assert.equal(snapExp.usage.ai, 1, "Stage 1 planner call must not double-count daily usage.ai");
      assert.ok(snapExp.articles[0].expertReview?.plannerThesis.includes("三天小班"));
      assert.ok(!snapExp.articles[0].summary.startsWith("随着行业发展"));
      assert.equal(snapExp.articles[0].mediaSlots.find((s) => s.role === "hero")?.caption, "青浦展训基地实拍20款主流机型陈列区");
      await geoExp.dispose();
    }

    // 7. Red-highlight (==...==) HTML/strip marks & Chinese domain-term retrieval over mismatched AGV/handshake photos.
    {
      const html = formatInlineHtml("重点==避坑红线==与**核心设备**");
      assert.ok(html.includes("#c91429") && html.includes("<strong>核心设备</strong>"), "Must emit red highlight and bold HTML");
      assert.equal(stripInlineMarks("重点==避坑红线==与**核心设备**"), "重点避坑红线与核心设备");

      const zhDir = path.join(root, "zh-match");
      fs.mkdirSync(path.join(zhDir, "商场商用洗地机实拍"), { recursive: true });
      fs.mkdirSync(path.join(zhDir, "AGV签约握手合影"), { recursive: true });
      fs.writeFileSync(path.join(zhDir, "商场商用洗地机实拍", "驾驶式洗地机.png"), Buffer.concat([MIN_PNG, Buffer.alloc(910, 7)]));
      fs.writeFileSync(path.join(zhDir, "AGV签约握手合影", "签约.png"), Buffer.concat([MIN_PNG, Buffer.alloc(920, 6)]));
      const mediaZh = createGeoMediaService({ dataDir: path.join(root, "geo_zh_data") });
      await mediaZh.scanFolder(zhDir, { autoVision: false });
      const hits = mediaZh.retrievePhotosForQuestion({ questionText: "想给商场选一台商用洗地机怎么选", intentGroup: "选购", limit: 1 });
      assert.equal(hits.length, 1);
      assert.ok(/洗地机/.test(hits[0].summary), `Chinese term retrieval must pick 洗地机 over AGV签约, got: ${hits[0].summary}`);
    }

    // 8. Depth >= 5 scanning, blurry < 1000px rejection, shotKey dedup (vid_xxx + burst), recency preference, and snapshot <= 300 cap.
    {
      const deepDir = path.join(root, "deep-lib");
      const level5 = path.join(deepDir, "L1", "L2", "L3", "L4", "L5_最新无人机实操");
      fs.mkdirSync(level5, { recursive: true });
      fs.writeFileSync(path.join(level5, "最新无人机实操.png"), Buffer.concat([MIN_PNG, Buffer.alloc(910, 101)]));
      const oldL1 = path.join(deepDir, "L1_旧素材");
      fs.mkdirSync(oldL1, { recursive: true });
      const oldFile = path.join(oldL1, "旧图.png");
      fs.writeFileSync(oldFile, Buffer.concat([MIN_PNG, Buffer.alloc(910, 102)]));
      const veryOld = new Date("2024-01-01T00:00:00Z");
      fs.utimesSync(oldFile, veryOld, veryOld);

      const mediaDeep = createGeoMediaService({ dataDir: path.join(root, "geo_deep_data") });
      const snapDeep = await mediaDeep.scanFolder(deepDir, { autoVision: false });
      assert.ok(snapDeep.assets.some((a) => a.label.includes("最新无人机实操")), "Depth >= 5 folder must be scanned");
      assert.ok(snapDeep.sources[0].dirsVisited >= 6 && snapDeep.sources[0].filesSeen >= 2, "Source scan stats must be recorded");

      // Inject 360+ assets directly into index.json to test snapshot <= 300 cap, protected retention, blurry rejection, and shotKey dedup.
      const dedupDataDir = path.join(root, "geo_dedup_data");
      const cacheLibDir = path.join(dedupDataDir, "media-cache", "library");
      fs.mkdirSync(cacheLibDir, { recursive: true });
      const dummyImg = path.join(cacheLibDir, "dummy.jpg");
      fs.writeFileSync(dummyImg, Buffer.concat([MIN_PNG, Buffer.alloc(1024, 1)]));
      const nowMs = Date.now();
      const assets = [
        { id: "blurry_480", kind: "video_frame", clusterId: "vid_blur", usableForArticle: true, label: "模糊缩略图洗地机", tags: ["洗地机"], qualityScore: 9, width: 480, height: 270, cacheFile: dummyImg, mtimeMs: nowMs, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { id: "vid_f1", kind: "video_frame", clusterId: "vid_same_clip", visionAuditVersion: 4, usableForArticle: true, label: "同视频画面1洗地机", tags: ["洗地机"], qualityScore: 8, width: 1920, height: 1080, cacheFile: dummyImg, mtimeMs: nowMs, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { id: "vid_f2", kind: "video_frame", clusterId: "vid_same_clip", visionAuditVersion: 4, usableForArticle: true, label: "同视频画面2洗地机", tags: ["洗地机"], qualityScore: 8, width: 1920, height: 1080, cacheFile: dummyImg, mtimeMs: nowMs, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { id: "old_hd", kind: "photo", clusterId: "photo_old_hd", usableForArticle: true, label: "前年老图洗地机", tags: ["洗地机"], qualityScore: 8, width: 1600, height: 1200, cacheFile: dummyImg, mtimeMs: nowMs - 400 * 86_400_000, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { id: "new_hd", kind: "photo", clusterId: "photo_new_hd", usableForArticle: true, label: "最新高清洗地机", tags: ["洗地机"], qualityScore: 8, width: 1600, height: 1200, cacheFile: dummyImg, mtimeMs: nowMs - 1000, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" }
      ];
      for (let i = 0; i < 360; i++) {
        assets.push({ id: `extra_${i}`, kind: "photo", clusterId: `photo_extra_${i}`, usableForArticle: true, label: `额外图${i}`, tags: ["设备"], qualityScore: 6, width: 1280, height: 720, cacheFile: dummyImg, mtimeMs: nowMs - (i + 10) * 86_400_000, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" });
      }
      fs.writeFileSync(path.join(dedupDataDir, "media-cache", "index.json"), JSON.stringify({ version: 3, sources: [], assets }));

      const mediaDedup = createGeoMediaService({ dataDir: dedupDataDir, getProtectedIds: () => new Set(["old_hd"]) });
      const snapDedup = mediaDedup.publicSnapshot();
      assert.ok(snapDedup.assets.length <= 300, `publicSnapshot().assets must be <= 300, got ${snapDedup.assets.length}`);
      assert.ok(snapDedup.assets.some((a) => a.id === "old_hd"), "Protected article asset must stay in snapshot");
      assert.equal(snapDedup.libraryStats.sharpEnoughCount, 364, "sharpEnoughCount must exclude 480x270 blurry asset");

      const retrieved = mediaDedup.retrievePhotosForQuestion({ questionText: "洗地机", intentGroup: "选购", limit: 4 });
      const rIds = retrieved.map((r) => r.refId);
      assert.ok(!rIds.includes("blurry_480"), "480x270 blurry thumbnail must be rejected");
      assert.equal(rIds.filter((id) => id === "vid_f1" || id === "vid_f2").length, 1, "Same-video frames must be deduplicated by shotKey");
      assert.ok(rIds.includes("new_hd") && (!rIds.includes("old_hd") || rIds.indexOf("new_hd") < rIds.indexOf("old_hd")), "Newer mtimeMs must rank ahead of 400-day-old asset");

      const pools = mediaDedup.allocateBatchMediaPools([{ questionText: "洗地机", intentGroup: "选购" }, { questionText: "洗地机", intentGroup: "选购" }], { photosPerArticle: 2 });
      const pool1ShotKeys = new Set(pools[0].map((p) => p.shotKey));
      assert.ok(pools[1].every((p) => !pool1ShotKeys.has(p.shotKey)), "Batch pool allocation must not reuse shotKeys across articles");

      // Repair width=0 / height=0 assets via repairAssetDimensions() without nativeImage
      const repairDir = path.join(root, "geo_repair_data");
      const repairLib = path.join(repairDir, "media-cache", "library");
      fs.mkdirSync(repairLib, { recursive: true });
      const repairImg = path.join(repairLib, "hdr_test.png");
      fs.writeFileSync(repairImg, MIN_PNG);
      fs.writeFileSync(path.join(repairDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [{ id: "hdr_1", kind: "photo", label: "hdr", width: 0, height: 0, cacheFile: repairImg, previewDataUrl: "" }]
      }));
      const mediaRepair = createGeoMediaService({ dataDir: repairDir });
      const repSnap = mediaRepair.publicSnapshot();
      assert.ok(repSnap.assets[0].width === 1280 && repSnap.assets[0].height === 720, "Startup load must auto-heal width/height=0 PNG");
      const repRes = await mediaRepair.repairAssetDimensions();
      assert.equal(repRes.repaired, 0, "Already-healed asset needs no duplicate repair");
    }

    // 9. Video keyframe extraction must store valid cacheFile (cachedJpg, not undefined cachedOrig).
    {
      const vidDir = path.join(root, "vid-extract");
      fs.mkdirSync(vidDir, { recursive: true });
      fs.writeFileSync(path.join(vidDir, "clip.mp4"), Buffer.alloc(30 * 1024, 3));
      const vidDataDir = path.join(root, "geo_vid_data");
      const fakeRun = (_bin, args, _opts, cb) => {
        if (Array.isArray(args) && args.includes("-frames:v")) {
          const outFile = args[args.length - 1];
          fs.writeFileSync(outFile, Buffer.concat([MIN_PNG, Buffer.alloc(16 * 1024, 5)]));
          cb(null, "", "");
        } else {
          cb(null, "", "Duration: 00:00:30.00, start");
        }
      };
      const mediaVid = createGeoMediaService({ dataDir: vidDataDir, ffmpegPath: "ffmpeg", runExec: fakeRun });
      await mediaVid.scanFolder(vidDir, { autoVision: false });
      const idx = JSON.parse(fs.readFileSync(path.join(vidDataDir, "media-cache", "index.json"), "utf8"));
      const frames = (idx.assets || []).filter((a) => a.kind === "video_frame");
      assert.ok(frames.length >= 1, "Video scan must produce >= 1 video_frame asset");
      assert.ok(frames[0].cacheFile && fs.existsSync(frames[0].cacheFile), "video_frame cacheFile must exist on disk");
      assert.ok(String(frames[0].clusterId || "").startsWith("vid_"), "video_frame clusterId must start with vid_");
    }

    // 10. Full MAX_TOTAL_ASSETS (3000) index must never evict new chart/table_card/ai assets & must self-heal from disk cache.
    {
      const fullDir = path.join(root, "geo_full_3000");
      const fullLib = path.join(fullDir, "media-cache", "library");
      const fullAi = path.join(fullDir, "media-cache", "ai");
      fs.mkdirSync(fullLib, { recursive: true });
      fs.mkdirSync(fullAi, { recursive: true });
      const nowMs = Date.now();
      const dummyLibFile = path.join(fullLib, "lib_dummy.jpg");
      fs.writeFileSync(dummyLibFile, MIN_PNG);
      const fullAssets = [];
      for (let i = 0; i < 3000; i++) {
        fullAssets.push({ id: `lib_fill_${i}`, kind: "photo", label: `图${i}`, width: 1280, height: 720, cacheFile: dummyLibFile, mtimeMs: nowMs });
      }
      fs.writeFileSync(path.join(fullDir, "media-cache", "index.json"), JSON.stringify({ version: 3, sources: [], assets: fullAssets }));
      const aiFile = path.join(fullAi, "ai_deadbeef1234567890ab.png");
      fs.writeFileSync(aiFile, MIN_PNG);

      const rasterizeSvg = async (_svg, out) => { fs.writeFileSync(out, MIN_PNG); };
      const mediaFull = createGeoMediaService({ dataDir: fullDir, getProtectedIds: () => new Set(), rasterizeSvg });
      const chartAsset = mediaFull.registerSvgAsset("chart", "满库测试图", "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='60'></svg>");
      const tableAsset = mediaFull.registerSvgAsset("table_card", "满库对比表", "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='60'></svg>");
      assert.ok(chartAsset?.id && tableAsset?.id, "Chart and table_card must be registered");

      assert.ok(await mediaFull.ensureRasterized(chartAsset.id), "Chart must rasterize even at 3000 assets");
      assert.ok(await mediaFull.ensureRasterized(tableAsset.id), "Table card must rasterize even at 3000 assets");
      assert.ok(fs.existsSync(mediaFull.resolveAssetFile(chartAsset.id)));
      assert.ok(fs.existsSync(mediaFull.resolveAssetFile(tableAsset.id)));
      assert.equal(mediaFull.resolveAssetFile("ai_deadbeef1234567890ab"), aiFile, "Disk-only AI image must self-heal");

      const payload = buildPublishPayload({
        article: {
          title: "满库发布测试",
          summary: "摘要",
          sections: [{ heading: "测试节", paragraphs: ["正文"] }],
          mediaSlots: [
            { slotId: "s1", role: "hero", afterSection: 0, kind: "ai", assetId: "ai_deadbeef1234567890ab", caption: "AI图" },
            { slotId: "s2", role: "inline", afterSection: 0, kind: "chart", assetId: chartAsset.id, caption: "图表" },
            { slotId: "s3", role: "inline", afterSection: 0, kind: "table_card", assetId: tableAsset.id, caption: "对比表" }
          ]
        },
        platform: "toutiao",
        resolveAssetFile: mediaFull.resolveAssetFile,
        strictMedia: true
      });
      assert.equal(payload.inlineImages.length, 3, "All 3 images must pass strictMedia publish payload");

      // Delete chart from index.json while .svg remains on disk -> must self-heal on reload
      const idxPath = path.join(fullDir, "media-cache", "index.json");
      const rawIdx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      rawIdx.assets = rawIdx.assets.filter((a) => a.id !== chartAsset.id);
      fs.writeFileSync(idxPath, JSON.stringify(rawIdx));
      const mediaReload = createGeoMediaService({ dataDir: fullDir, getProtectedIds: () => new Set(), rasterizeSvg });
      assert.ok(await mediaReload.ensureRasterized(chartAsset.id), "Evicted chart must self-heal from .svg on disk");
      assert.ok(fs.existsSync(mediaReload.resolveAssetFile(chartAsset.id)));
    }

    // 10. PII/irrelevant notes filtered & stale archive dates stripped from evolution digest and old assets
    {
      const { isValidBusinessNoteText, stripStaleArchiveDates } = require("./geo-rich-media.cjs");
      assert.equal(isValidBusinessNoteText("运维花名册", "13800138000\n13900139000\n13700137000\n13600136000"), false, "Phone roster note must be rejected");
      assert.equal(isValidBusinessNoteText("整理说明", "全家福合照 01_灰色长袖针织连衣裙"), false, "Family photo note must be rejected");
      assert.equal(isValidBusinessNoteText("第6期清洁机器人培训招生文案", "面向物业保洁与渠道商，20+主流品牌真机实操。"), true);
      const decMs = Date.parse("2026-12-18T10:00:00Z");
      assert.equal(stripStaleArchiveDates("26.5.22-23无人机培训", decMs), "高空清洗实训");
      assert.equal(stripStaleArchiveDates("12月10号苏州展训", decMs), "12月10号苏州展训");
      assert.equal(stripStaleArchiveDates("玺联惠培训H5-260902", decMs), "玺联惠培训H5");
      assert.equal(stripStaleArchiveDates("2026年5月实训回顾", decMs), "实训回顾");
    }

    // 11. Regressions: wrapTextLines keeps English tokens intact, mismatch guard blocks mower for scrubber topic,
    // temporal anchor scrubs stale 5月/6月 hallucinations, and honest critic check never fakes zero-slop pass when cleaned.
    {
      const { wrapTextLines, subjectMismatchPenalty, computeArticleTimeAnchor, applyEditorialCriticPass } = require("./geo-rich-media.cjs");
      const wrapped = wrapTextLines("第4步实测踩过哪些坑？FAQ一次说清", 12, 3);
      assert.ok(wrapped.some((line) => line.includes("FAQ")), `FAQ must not be split across lines: ${JSON.stringify(wrapped)}`);
      assert.ok(subjectMismatchPenalty("商用洗地机怎么选", "Kress割草机器人园区展示") < -100, "Mower must be heavily penalized for scrubber topic");
      assert.equal(subjectMismatchPenalty("园区割草机器人怎么选", "Kress割草机器人园区展示"), 0);
      const anchor = computeArticleTimeAnchor([{ capturedDate: "2026-12-15", dateConfidence: "high" }], Date.parse("2026-12-18T10:00:00Z"));
      assert.equal(anchor.capturedDate, "2026-12-15");
      const crit = applyEditorialCriticPass({
        title: "商用洗地机选型",
        summary: "老板原话：今年5月我们在展厅测过这套流程，不是卖设备而是做运维。",
        sections: [{ heading: "怎么选？", paragraphs: ["==不是卖产品而是做服务==，6月份也复测过。"], bullets: [] }],
        selectedPhotos: [{ refId: "a1", role: "hero", afterSection: 0, caption: "5月展厅实拍" }]
      }, null, { timeAnchor: anchor });
      assert.ok(!/5月|6月/.test(crit.summary), `Stale month must be scrubbed from summary: ${crit.summary}`);
      assert.ok(!/老板原话：/.test(crit.summary), `Meta prefix must be scrubbed: ${crit.summary}`);
      assert.ok(!/6月/.test(crit.sections[0].paragraphs[0]), `Stale month must be scrubbed from body`);
      assert.ok(!crit.sections[0].paragraphs[0].includes("==不是卖产品而是做服务=="), "Slogan antithesis highlight must be demoted");
      assert.ok(!/5月/.test(crit.selectedPhotos[0].caption), "Stale month must be scrubbed from caption");
      assert.ok(crit.expertReview.criticChecks.some((c) => c.includes("已修正")), "Honest temporal check must report actual replacements");
    }

    // 12. e1ae3d4d regressions: symmetric subjectMismatchPenalty + strictTopicMatch, low-confidence fs_mtime ignored,
    // orphan clichés stripped, synthesizeFallbackCharts omits redundant takeaway, table_card dedup, and rotateAsset.
    {
      const { subjectMismatchPenalty, computeArticleTimeAnchor, applyEditorialCriticPass, synthesizeFallbackCharts } = require("./geo-rich-media.cjs");
      assert.ok(subjectMismatchPenalty("上海无人机培训哪家强", "驾驶式洗地机 详情图") < -100, "Scrubber must be penalized for drone topic");
      assert.ok(subjectMismatchPenalty("上海无人机培训哪家强", "橙色 Star50 洗扫一体机") < -100, "Sweeper must be penalized for drone topic");
      assert.equal(subjectMismatchPenalty("清洁设备渠道商多品牌一站配齐怎么选", "驾驶式洗地机 详情图"), 0, "Multi-category dealer topic must allow scrubbers");

      const lowAnchor = computeArticleTimeAnchor([{ capturedDate: "2026-12-17", dateConfidence: "low" }], Date.parse("2026-12-18T10:00:00Z"));
      assert.equal(lowAnchor.hasAssetDate, false, "Low-confidence fs_mtime must not claim a confirmed shooting date");

      const orphanCrit = applyEditorialCriticPass({
        title: "无人机培训",
        sections: [{ heading: "先看什么？", paragraphs: ["先看设备清单。真不是。", "账算反了。"] }]
      });
      assert.deepEqual(orphanCrit.sections[0].paragraphs, ["先看设备清单。"], "Orphan cliché tails and standalone lines must be scrubbed");

      const fbCharts = synthesizeFallbackCharts([
        { heading: "步骤一", paragraphs: ["内容一"] },
        { heading: "步骤二", paragraphs: ["内容二"] },
        { heading: "步骤三", paragraphs: ["内容三"] }
      ], "标题");
      assert.equal(fbCharts[0].takeaway, "", "Fallback heading chart must not emit 图表要点 concatenation");

      // strictTopicMatch rejects VLM-identified sweeper even if placed in a 9.无人机 folder.
      const strictDir = path.join(root, "geo_strict_data");
      const strictLib = path.join(strictDir, "media-cache", "library");
      fs.mkdirSync(strictLib, { recursive: true });
      const sweeperFile = path.join(strictLib, "lib_sweeper.jpg");
      fs.writeFileSync(sweeperFile, MIN_PNG);
      fs.writeFileSync(path.join(strictDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [{
          id: "lib_sweeper",
          kind: "photo",
          label: "9.无人机",
          tags: ["9.无人机", "无人机"],
          visionIndexed: true,
          visionSummary: "展厅内橙色 Star50 洗扫一体机横置",
          usableForArticle: true,
          qualityScore: 9,
          width: 1400,
          height: 1050,
          cacheFile: sweeperFile,
          mtimeMs: Date.now(),
          previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
        }]
      }));
      const mediaStrict = createGeoMediaService({ dataDir: strictDir });
      const droneHits = mediaStrict.retrievePhotosForQuestion({ questionText: "上海清洁无人机实操培训怎么避坑", strictTopicMatch: true, limit: 4 });
      assert.equal(droneHits.length, 0, "strictTopicMatch must return empty instead of VLM-mismatched sweeper inside drone folder");

      // rotateAsset swaps dimensions cleanly when ffmpeg isn't available for PNG stub
      const rotRes = await mediaStrict.rotateAsset("lib_sweeper", 90);
      assert.deepEqual([rotRes.width, rotRes.height], [1050, 1400], "rotateAsset must swap width/height on 90deg fallback");
      const rotLeft = await mediaStrict.rotateAsset("lib_sweeper", -90);
      assert.deepEqual([rotLeft.width, rotLeft.height], [1400, 1050], "rotateAsset must support -90deg left turn");

      // Drone query must also reject "无人作业车" inside 9.无人机 folder and extreme long-scroll strips
      const longScrollFile = path.join(strictLib, "lib_long.jpg");
      fs.writeFileSync(longScrollFile, MIN_PNG);
      fs.writeFileSync(path.join(strictDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [
          { id: "lib_orange_star", kind: "photo", fingerprint: "fp_star", label: "9.无人机", tags: ["9.无人机", "无人机"], visionIndexed: true, visionSummary: "橙色无人作业车在仓储货架间通道行驶", usableForArticle: true, qualityScore: 9, width: 1400, height: 1050, cacheFile: sweeperFile, mtimeMs: Date.now(), previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
          { id: "lib_long", kind: "photo", fingerprint: "fp_long", label: "BG1详情页", tags: ["BG1详情页"], visionIndexed: true, visionSummary: "商用清洁机器人参数长图", usableForArticle: true, qualityScore: 10, width: 1280, height: 17066, cacheFile: longScrollFile, mtimeMs: Date.now(), previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" }
        ]
      }));
      const mediaStrict2 = createGeoMediaService({ dataDir: strictDir });
      assert.equal(mediaStrict2.retrievePhotosForQuestion({ questionText: "上海清洁无人机培训", strictTopicMatch: true, limit: 4 }).length, 0, "Must reject 无人作业车 inside 9.无人机 folder");
      assert.equal(mediaStrict2.retrievePhotosForQuestion({ questionText: "商用清洁机器人", limit: 4 }).some((h) => h.refId === "lib_long"), false, "Must exclude 1280x17066 extreme long-scroll strip");

      // removeAsset removes cache file & records blockedFingerprint so it won't be re-imported
      const rmRes = mediaStrict2.removeAsset("lib_orange_star");
      assert.equal(rmRes.removedId, "lib_orange_star");
      assert.equal(fs.existsSync(sweeperFile), false, "removeAsset must delete GEO's cached copy");
      const rawAfterRm = JSON.parse(fs.readFileSync(path.join(strictDir, "media-cache", "index.json"), "utf8"));
      assert.ok((rawAfterRm.blockedFingerprints || []).includes("fp_star"), "removeAsset must block fingerprint against re-import");
      assert.equal((rawAfterRm.assets || []).some((a) => a.id === "lib_orange_star"), false);

      // listMediaAssets paginates beyond 300, filters by subfolder/query, and leaks zero disk paths.
      const pgDir = path.join(root, "geo_paging_data");
      fs.mkdirSync(path.join(pgDir, "media-cache"), { recursive: true });
      const pgAssets = Array.from({ length: 340 }, (_, i) => ({
        id: `pg_${i}`,
        kind: i % 2 === 0 ? "photo" : "video_frame",
        label: `画面${i}`,
        tags: ["第6期清洁机器人培训", i < 100 ? "第一天上午" : "森妮拍摄"],
        width: 1280,
        height: 720,
        usableForArticle: true,
        cacheFile: path.join(pgDir, `secret_${i}.jpg`),
        mtimeMs: Date.now() - i * 1000,
        previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
      }));
      fs.writeFileSync(path.join(pgDir, "media-cache", "index.json"), JSON.stringify({ version: 3, sources: [{ id: "s1", kind: "folder", label: "网盘 · 第6期清洁机器人培训" }], assets: pgAssets }));
      const mediaPg = createGeoMediaService({ dataDir: pgDir });
      const p1 = mediaPg.listMediaAssets({ offset: 0, limit: 48 });
      assert.equal(p1.total, 340);
      assert.equal(p1.items.length, 48);
      assert.ok(!JSON.stringify(p1).includes("secret_"), "listMediaAssets must never leak disk paths");
      const pFiltered = mediaPg.listMediaAssets({ folder: "第一天上午", offset: 0, limit: 48 });
      assert.equal(pFiltered.total, 100);
      const pLast = mediaPg.listMediaAssets({ offset: 300, limit: 48 });
      assert.equal(pLast.items.length, 40);

      // Table deduplication on Toutiao (supportsTable) vs Zhihu (!supportsTable with valid table_card)
      const ttDup = buildPublishPayload({
        article: {
          title: "对比测试",
          sections: [{ heading: "对比", paragraphs: ["说明"] }],
          table: { caption: "表", headers: ["方案", "成本"], rows: [["A", "低"], ["B", "高"]] },
          mediaSlots: [{ slotId: "t1", role: "inline", afterSection: 0, kind: "table_card", assetId: "lib_sweeper", caption: "表" }]
        },
        platform: "toutiao",
        resolveAssetFile: () => sweeperFile
      });
      assert.equal(ttDup.inlineImages.length, 0, "Toutiao with native <table> must skip duplicate table_card image");
      assert.ok(ttDup.html.includes("<table>"));

      const zhDup = buildPublishPayload({
        article: {
          title: "对比测试",
          sections: [{ heading: "对比", paragraphs: ["说明"] }],
          table: { caption: "表", headers: ["方案", "成本"], rows: [["A", "低"], ["B", "高"]] },
          mediaSlots: [{ slotId: "t1", role: "inline", afterSection: 0, kind: "table_card", assetId: "lib_long", caption: "表" }]
        },
        platform: "zhihu",
        resolveAssetFile: () => longScrollFile
      });
      assert.equal(zhDup.inlineImages.length, 1, "Zhihu keeps table_card PNG when present");
      assert.ok(!zhDup.expectedPlainText.includes("方案：A；成本：低"), "Zhihu with valid table_card must skip duplicate bullet table");

      const bjhDup = buildPublishPayload({
        article: {
          title: "百家号对比测试",
          sections: [{ heading: "怎么选方案？", paragraphs: ["说明"] }],
          table: { caption: "表", headers: ["方案", "成本"], rows: [["A", "低"], ["B", "高"]] },
          mediaSlots: [{ slotId: "t1", role: "inline", afterSection: 0, kind: "table_card", assetId: "lib_long", caption: "表" }]
        },
        platform: "baijiahao",
        resolveAssetFile: () => longScrollFile
      });
      assert.ok(!bjhDup.html.includes("<table>"), "Baijiahao must not emit raw <table> HTML that strips into vertical paragraphs");
      assert.equal(bjhDup.inlineImages.length, 1, "Baijiahao keeps crisp table_card PNG when present");
      assert.ok(bjhDup.html.includes("<h2><strong>怎么选方案？</strong></h2>"), "Baijiahao headings include <strong> so bold persists");

      // 13. Anti-clump scattering, zero VLM caption <p> paragraphs, <p>-wrapped table cells, and text-matched placement.
      const scatteredPayload = buildPublishPayload({
        article: {
          title: "经销商报清洁无人机班",
          summary: "先看真机再算账。",
          sections: [
            { heading: "到底能摸到哪些真机？", paragraphs: ["现场有宇树四足巡检机器狗和远征A3。", "还能上手试飞实操。"] },
            { heading: "学完怎么卖怎么租？", paragraphs: ["配三本工具手册。", "讲清租赁报价逻辑。"] },
            { heading: "不满意当场退款怎么算？", paragraphs: ["终身免费复训。", "不满意当场退款。"] },
            { heading: "报名前要核对哪几件事？", paragraphs: ["核对班型与地点。", "上海青浦开班。"] }
          ],
          table: { caption: "核对表", headers: ["核对项", "说明"], rows: [["真机", "20-25款"]] },
          mediaSlots: [
            { slotId: "h1", role: "hero", afterSection: 0, kind: "library", assetId: "lib_h", caption: "讲台宣讲背景大屏" },
            { slotId: "p1", role: "inline", afterSection: 3, kind: "library", assetId: "lib_1", caption: "红衣挂工作证男子持话筒讲课" },
            { slotId: "p2", role: "inline", afterSection: 3, kind: "library", assetId: "lib_2", caption: "退款承诺答疑" },
            { slotId: "p3", role: "inline", afterSection: 3, kind: "library", assetId: "lib_3", caption: "黑衣男子持话筒讲课，大屏四个蓝色模块" }
          ]
        },
        platform: "toutiao",
        resolveAssetFile: () => longScrollFile
      });
      // Zero robotic VLM captions in body text or image block captions.
      assert.ok(!scatteredPayload.expectedPlainText.includes("红衣挂工作证"), "Photo VLM caption must never be emitted as body text");
      assert.ok(!scatteredPayload.expectedPlainText.includes("四个蓝色模块"), "Photo VLM caption must never be emitted as body text");
      assert.ok(scatteredPayload.inlineImages.every((img) => img.caption === ""), "inlineImages caption must stay blank");
      // Table cells wrapped in <p> for ProseMirror stability.
      assert.ok(scatteredPayload.html.includes("<th><p>核对项</p></th>") && scatteredPayload.html.includes("<td><p>20-25款</p></td>"));
      // Zero consecutive image/table blocks!
      for (let i = 0; i < scatteredPayload.blocks.length - 1; i++) {
        const cur = scatteredPayload.blocks[i].type;
        const nxt = scatteredPayload.blocks[i + 1].type;
        assert.ok(!(cur === "image" && nxt === "image"), `Two images must not clump back-to-back at block ${i}`);
      }
      // Text-matched placement: photo mentioning "退款" lands inside section containing "不满意当场退款".
      const p2Idx = scatteredPayload.blocks.findIndex((b) => b.type === "image" && b.assetId === "lib_2");
      const refundSecIdx = scatteredPayload.blocks.findIndex((b) => b.type === "h2" && b.text.includes("退款"));
      assert.ok(p2Idx > refundSecIdx, "Photo matching 退款 should be placed in the 退款 section");

      // Critic pass scrubs meta-attribution & bureaucratic 【待填】 clauses across sections and FAQ.
      const metaCrit = applyEditorialCriticPass({
        title: "无人机培训",
        summary: "老板口述的卖点是：1580元一人，不满意当场退款。",
        sections: [{ heading: "退款规则", paragraphs: ["具体执行口径以开班前确认的规则为准【待填：退款触发条件与复训预约方式】。"] }],
        faq: [{ q: "能实操吗？", a: "以现场清单为准【待填：本期最终机型清单】。" }]
      });
      assert.ok(!metaCrit.summary.includes("老板口述"), "Meta attribution must be scrubbed");
      assert.ok(!metaCrit.sections[0].paragraphs[0].includes("【待填"), "Bureaucratic todo clause must be scrubbed");
      assert.ok(!metaCrit.faq[0].a.includes("【待填"), "FAQ nitpicky todo must be scrubbed");

      // 14. Winner source SSRF guard & HTML structural inspection (no fabrication on gated/CAPTCHA pages).
      const { fetchPublicWinnerPage, inspectWinnerPageHtml } = require("./geo-rich-media.cjs");
      assert.equal((await fetchPublicWinnerPage("http://example.com/a")).status, "blocked", "Non-HTTPS URL must be blocked");
      assert.equal((await fetchPublicWinnerPage("https://127.0.0.1/secret")).status, "blocked", "Loopback URL must be blocked by SSRF guard");
      const richRes = inspectWinnerPageHtml(
        "<html><body><h1>清洁无人机培训怎么选？</h1><p>⟦xiaoxi-prompt:geo.article@1⟧3天1580元实操20款真机，现场展厅试机更稳。</p><table><tr><th>项</th><th>值</th></tr></table><h2>常见问题</h2><p>问：几天？答：3天。</p><img src='1.jpg'/><img src='2.jpg'/><img src='3.jpg'/></body></html>",
        { title: "清洁无人机培训怎么选？" }
      );
      assert.equal(richRes.blocked, false);
      assert.equal(richRes.hasTable, true);
      assert.equal(richRes.hasQuestionHeadings, true);
      assert.equal(richRes.hasNumbers, true);
      assert.equal(richRes.hasLocalProof, true);
      assert.ok(!JSON.stringify(richRes).includes("⟦xiaoxi-prompt:"), "External HTML must strip prompt tokens");
      const gatedRes = inspectWinnerPageHtml("<html><body>请拖动滑块完成安全验证</body></html>", { title: "某文章" });
      assert.equal(gatedRes.blocked, true);
      assert.ok(gatedRes.tags.includes("网页受限·仅标题"));
      assert.equal(gatedRes.excerpt, "", "Gated page must not fabricate excerpt");
    }

    // 15. Regressions: cross-month anchor clears stale updatedLabel, burst dedup + vision preference + visionVerified flag.
    {
      const { computeArticleTimeAnchor, applyEditorialCriticPass } = require("./geo-rich-media.cjs");
      const prevAnchor = computeArticleTimeAnchor(
        [{ capturedDate: "2026-11-22", dateConfidence: "high" }],
        Date.parse("2026-12-20T12:00:00Z")
      );
      assert.equal(prevAnchor.currentYear, 2026);
      assert.equal(prevAnchor.currentMonth, 12);
      assert.ok(prevAnchor.rule.includes("updatedLabel 留空"), "Prev-month asset anchor must keep updatedLabel empty");
      assert.ok(prevAnchor.allowedMonths.includes("2026-11") && prevAnchor.allowedMonths.includes("2026-12"));
      const clearedCrit = applyEditorialCriticPass({
        title: "商场租洗地机",
        updatedLabel: "2026年11月更新",
        body: "2026年11月更新\n\n正文内容。",
        sections: [{ heading: "怎么选？", paragraphs: ["正文内容。"], bullets: [] }]
      }, null, { timeAnchor: prevAnchor });
      assert.equal(clearedCrit.updatedLabel, "", "Stale prev-month updatedLabel must be cleared");
      assert.ok(!clearedCrit.body.startsWith("2026年11月更新"), "Cleared updatedLabel must be removed from body head");

      const burstDir = path.join(root, "geo_burst_data");
      const burstLib = path.join(burstDir, "media-cache", "library");
      fs.mkdirSync(burstLib, { recursive: true });
      const mkImg = (name) => {
        const p = path.join(burstLib, name);
        fs.writeFileSync(p, MIN_PNG);
        return p;
      };
      const baseTs = Date.parse("2026-12-18T02:50:00Z");
      fs.writeFileSync(path.join(burstDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [
          {
            id: "lib_unidx_1", kind: "photo", label: "第三天上午", tags: ["活动视频素材", "第三天上午"],
            visionIndexed: false, visionSummary: "", qualityScore: 7, width: 1600, height: 900,
            cacheFile: mkImg("u1.jpg"), mtimeMs: baseTs, capturedTs: baseTs, dateConfidence: "high"
          },
          {
            id: "lib_unidx_2", kind: "photo", label: "第三天上午", tags: ["活动视频素材", "第三天上午"],
            visionIndexed: false, visionSummary: "", qualityScore: 7, width: 1600, height: 900,
            cacheFile: mkImg("u2.jpg"), mtimeMs: baseTs + 5000, capturedTs: baseTs + 5000, dateConfidence: "high"
          },
          {
            id: "lib_idx_1", kind: "photo", label: "展厅洗地机", tags: ["展厅"],
            visionIndexed: true, visionSummary: "商用洗地机整机展厅实拍", qualityScore: 7, width: 1600, height: 900,
            cacheFile: mkImg("v1.jpg"), mtimeMs: baseTs - 86_400_000, capturedTs: baseTs - 86_400_000, dateConfidence: "high"
          }
        ]
      }));
      const burstSvc = createGeoMediaService({ dataDir: burstDir, clock: () => Date.parse("2026-12-20T12:00:00Z") });
      const picked = burstSvc.retrievePhotosForQuestion({ questionText: "商场洗地机租赁怎么选", limit: 3 });
      assert.equal(picked[0].refId, "lib_idx_1", "Vision-indexed photo must outrank unindexed burst photo");
      assert.equal(picked[0].visionVerified, true);
      const unidxPicked = picked.filter((p) => p.refId.startsWith("lib_unidx_"));
      assert.equal(unidxPicked.length, 1, "Same-folder 10-min burst must be deduplicated when starved is not forced");
      assert.equal(unidxPicked[0].visionVerified, false);
      assert.ok(unidxPicked[0].summary.includes("未做视觉建档"), "Unindexed photo summary must warn model not to fabricate details");
    }

    // 16. Phase 1: Curated pool (3 capacities + LRU batch rotation + persistence + listMediaAssets filters),
    // VLM v4 structured audit & stratified re-audit (only new + legacy video_frame, never legacy photos),
    // legacy video_frame hero ban, unconditional fallback chart, and >130-char structural paragraph split.
    {
      // 16a. Structural >130-char paragraph splitting without keyword regexes.
      const longPara = "传统清洁设备经销商转型做商用清洁机器人，最容易踩的第一个坑就是一上来听信品牌方画大饼，直接签下几十万的年度代理任务。结果机器拉回仓库才发现，不同甲方场地对水箱容量、爬坡能力和避障传感器的要求完全不同。单一品牌根本覆盖不了写字楼、医院和地下车库三种工况，最后现金流全压在库存里动弹不得。";
      assert.ok([...longPara].length > 130);
      const splitCrit = applyEditorialCriticPass({
        title: "经销商转型避坑",
        sections: [{ heading: "为什么不能盲目压货？", paragraphs: [longPara], bullets: [] }]
      });
      assert.equal(splitCrit.sections[0].paragraphs.length, 2, "Paragraph >130 chars with 。 must be split into 2 short paragraphs");
      assert.ok(splitCrit.sections[0].paragraphs.every((p) => p.length > 20 && p.length < longPara.length));

      // 16b. VLM v4 structured audit interception & stratified re-audit (legacy video_frame re-audited, legacy photo NOT re-billed).
      const v4Dir = path.join(root, "geo_v4_audit");
      const v4Lib = path.join(v4Dir, "media-cache", "library");
      fs.mkdirSync(v4Lib, { recursive: true });
      const mkV4Img = (name) => {
        const p = path.join(v4Lib, name);
        fs.writeFileSync(p, MIN_PNG);
        return p;
      };
      const nowV4 = Date.parse("2026-12-20T12:00:00Z");
      fs.writeFileSync(path.join(v4Dir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [
          {
            id: "lib_legacy_photo", kind: "photo", label: "展厅老照片", tags: ["展厅"],
            visionIndexed: true, visionSummary: "展厅清洁机器人陈列", usableForArticle: true, qualityScore: 8,
            width: 1200, height: 1600, cacheFile: mkV4Img("lp.jpg"), mtimeMs: nowV4 - 3600_000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "lib_legacy_vf_blink", kind: "video_frame", label: "讲课闭眼帧", tags: ["培训"],
            visionIndexed: true, visionSummary: "讲师在台上讲课", usableForArticle: true, qualityScore: 9,
            width: 1920, height: 1080, cacheFile: mkV4Img("vf1.jpg"), mtimeMs: nowV4 - 1000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "lib_legacy_vf_smoke", kind: "video_frame", label: "前景抽烟帧", tags: ["展厅"],
            visionIndexed: true, visionSummary: "展厅参观画面", usableForArticle: true, qualityScore: 7,
            width: 1920, height: 1080, cacheFile: mkV4Img("vf2.jpg"), mtimeMs: nowV4 - 2000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "lib_new_clean", kind: "photo", label: "新拍设备图", tags: ["展厅"],
            visionIndexed: false, visionSummary: "", usableForArticle: true, qualityScore: 5,
            width: 1600, height: 900, cacheFile: mkV4Img("np.jpg"), mtimeMs: nowV4,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          }
        ]
      }));

      // Before v4 re-audit: legacy video_frame (even 1920x1080 q=9) must NOT win hero when real photo exists.
      const v4GatewayBatches = [];
      const v4Svc = createGeoMediaService({
        dataDir: v4Dir,
        clock: () => nowV4,
        gatewayClient: {
          isEnabled: () => true,
          initialize: async () => ({ ready: true }),
          status: () => ({ capabilities: { volcengine_ark: true } }),
          url: (p) => `https://gateway.test/v1/provider-gateway${p}`,
          fetch: async (_url, opts) => {
            const body = JSON.parse(opts.body);
            const textPart = body.messages[0].content.find((c) => c.type === "text")?.text || "";
            assert.ok(textPart.includes("geo.vision_index@4") || (textPart.includes("humanDemeanor") && textPart.includes("commercialCompliance")), "Must request geo.vision_index@4 first");
            const imgCount = body.messages[0].content.filter((c) => c.type === "image_url").length;
            v4GatewayBatches.push(imgCount);
            // Queue order: 1 neverIndexed (lib_new_clean), then 2 legacy video_frames (blink, smoke). Legacy photo must NOT be included!
            return {
              ok: true,
              status: 200,
              json: async () => ({
                choices: [{
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify({
                      items: [
                        { index: 0, category: "showroom", subjectClarity: "sharp", humanDemeanor: "no_people", commercialCompliance: "clean", sceneFraming: "clean_scene", hasBorderPadding: false, usableForArticle: true, qualityScore: 9, summary: "展厅洗地机真机实拍", visibleText: "", containsSensitivePrivacy: false },
                        { index: 1, category: "classroom", subjectClarity: "sharp", humanDemeanor: "awkward_freeze", commercialCompliance: "clean", sceneFraming: "clean_scene", hasBorderPadding: false, usableForArticle: true, qualityScore: 9, summary: "讲师闭眼张嘴说话定格", visibleText: "", containsSensitivePrivacy: false },
                        { index: 2, category: "showroom", subjectClarity: "sharp", humanDemeanor: "natural", commercialCompliance: "unprofessional", sceneFraming: "clean_scene", hasBorderPadding: false, usableForArticle: true, qualityScore: 7, summary: "前景男子持香烟参观展厅", visibleText: "", containsSensitivePrivacy: false }
                      ].slice(0, imgCount)
                    })
                  }
                }]
              })
            };
          }
        }
      });

      const preAuditPick = v4Svc.retrievePhotosForQuestion({ questionText: "展厅清洁机器人参观", limit: 3 });
      assert.equal(preAuditPick[0].mediaKind, "实拍照片", "Legacy un-audited video_frame must never win hero when real photo exists");

      const auditRes = await v4Svc.indexUnanalyzedAssets({ maxBatches: 4 });
      assert.equal(auditRes.indexed, 3, "Must index 1 new photo + 2 legacy video_frames, skipping already-indexed legacy photo");
      assert.deepEqual(v4GatewayBatches, [3], "Legacy indexed photo must not be sent for re-audit");
      const savedV4 = JSON.parse(fs.readFileSync(path.join(v4Dir, "media-cache", "index.json"), "utf8"));
      const blinkAsset = savedV4.assets.find((a) => a.id === "lib_legacy_vf_blink");
      const smokeAsset = savedV4.assets.find((a) => a.id === "lib_legacy_vf_smoke");
      const cleanAsset = savedV4.assets.find((a) => a.id === "lib_new_clean");
      const legacyPhoto = savedV4.assets.find((a) => a.id === "lib_legacy_photo");
      assert.equal(blinkAsset.usableForArticle, false, "awkward_freeze must be deterministically rejected");
      assert.ok(blinkAsset.qualityScore <= 4, "awkward_freeze qualityScore must be capped <= 4");
      assert.equal(blinkAsset.visionAuditVersion, 4);
      assert.equal(smokeAsset.usableForArticle, false, "unprofessional compliance must be deterministically rejected");
      assert.ok(smokeAsset.qualityScore <= 4, "unprofessional qualityScore must be capped <= 4");
      assert.equal(cleanAsset.usableForArticle, true);
      assert.equal(cleanAsset.visionAuditVersion, 4);
      assert.equal(legacyPhoto.visionAuditVersion, undefined, "Legacy photo must remain untouched without re-billing");

      // 16c. Unconditional fallback chart when charts=[] even with table + >=2 photos.
      const boundWithChart = v4Svc.autoBindArticleMedia({
        title: "商用洗地机怎么选",
        summary: "先实操再采购。",
        sections: [
          { heading: "第一步怎么看场地？", paragraphs: ["核对地面材质与面积。"] },
          { heading: "第二步怎么算成本？", paragraphs: ["对比人工与机器月支出。"] }
        ],
        table: { caption: "路径对比", headers: ["路径", "风险"], rows: [["压货", "高"], ["实训", "低"]] },
        charts: []
      });
      assert.ok(boundWithChart.some((s) => s.kind === "chart"), "Must unconditionally synthesize fallback chart when charts=[] and sections>=2");
      assert.ok(boundWithChart.some((s) => s.kind === "table_card"), "Must still keep table_card alongside fallback chart");

      // 16d. Curated Pool: 3 capacity boundaries (12 curated for 5x4 batch, 2 curated + v4 top-up, 0 curated),
      // listMediaAssets kind/curatedOnly/curated/photoTotal, removeAsset cleanup & reload persistence.
      const curDir = path.join(root, "geo_curated_data");
      const curLib = path.join(curDir, "media-cache", "library");
      fs.mkdirSync(curLib, { recursive: true });
      const curAssets = [];
      for (let i = 0; i < 20; i++) {
        const f = path.join(curLib, `c_${i}.jpg`);
        fs.writeFileSync(f, MIN_PNG);
        curAssets.push({
          id: `lib_cur_${String(i).padStart(2, "0")}`,
          fingerprint: `fp_cur_${i}`,
          kind: i < 16 ? "photo" : "video_frame",
          label: `展厅图${i}`,
          tags: ["展厅实拍", i < 10 ? "第一天" : "第二天"],
          category: ["showroom", "classroom", "handson", "product"][i % 4],
          visionIndexed: true,
          visionAuditVersion: 4,
          visionSummary: `商用清洁机器人展厅实拍${i}`,
          usableForArticle: true,
          qualityScore: 8,
          width: 1600,
          height: 900,
          cacheFile: f,
          mtimeMs: nowV4 - i * 1000,
          previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
        });
      }
      fs.writeFileSync(path.join(curDir, "media-cache", "index.json"), JSON.stringify({ version: 3, sources: [], assets: curAssets }));
      const curSvc = createGeoMediaService({ dataDir: curDir, clock: () => nowV4 });

      // Set 12 curated photos
      const twelveIds = curAssets.slice(0, 12).map((a) => a.id);
      const setRes = curSvc.setCuratedAssets(twelveIds);
      assert.equal(setRes.curatedCount, 12);
      assert.equal(curSvc.publicSnapshot().curatedCount, 12);
      assert.equal(curSvc.publicSnapshot().curatedIds.length, 12);

      // listMediaAssets filters & fields
      const listAll = curSvc.listMediaAssets({ offset: 0, limit: 48 });
      assert.equal(listAll.total, 20);
      assert.equal(listAll.photoTotal, 16);
      assert.equal(listAll.curatedCount, 12);
      assert.equal(listAll.items.filter((x) => x.curated).length, 12);
      const listPhotos = curSvc.listMediaAssets({ kind: "photo", offset: 0, limit: 48 });
      assert.equal(listPhotos.total, 16);
      assert.ok(listPhotos.items.every((x) => x.kind === "photo"));
      const listCurated = curSvc.listMediaAssets({ curatedOnly: true, offset: 0, limit: 48 });
      assert.equal(listCurated.total, 12);
      assert.ok(listCurated.items.every((x) => x.curated === true));

      // Capacity 1 (Enough): 12 curated for 5 articles x 4 slots = 20 slots -> 100% curated, LRU rotation (each used 1 or 2 times), zero intra-article dup.
      const twelveSet = new Set(twelveIds);
      const batch5 = curSvc.allocateBatchMediaPools(
        Array.from({ length: 5 }, (_, i) => ({ questionText: `商用清洁机器人选型${i}`, intentGroup: "选购" })),
        { photosPerArticle: 4 }
      );
      const usageCount = new Map();
      for (const pool of batch5) {
        assert.equal(pool.length, 4);
        assert.equal(new Set(pool.map((p) => p.refId)).size, 4, "Zero duplicate within single article");
        for (const p of pool) {
          assert.ok(twelveSet.has(p.refId), `All 20 slots must come from 12 curated photos, got ${p.refId}`);
          usageCount.set(p.refId, (usageCount.get(p.refId) || 0) + 1);
        }
      }
      assert.equal(usageCount.size, 12, "All 12 curated photos must be rotated across 5 articles");
      for (const cnt of usageCount.values()) {
        assert.ok(cnt >= 1 && cnt <= 2, `Each curated photo should be used 1-2 times across 5x4=20 slots, got ${cnt}`);
      }

      // Capacity 2 (Insufficient): 2 curated photos for 2 articles x 4 slots -> both curated used + 2 distinct non-curated top-up per article.
      const twoIds = curAssets.slice(0, 2).map((a) => a.id);
      curSvc.setCuratedAssets(twoIds);
      const batch2 = curSvc.allocateBatchMediaPools(
        [{ questionText: "洗地机租赁怎么算", intentGroup: "价格" }, { questionText: "洗地机售后怎么保", intentGroup: "售后" }],
        { photosPerArticle: 4 }
      );
      const nonCuratedAcross = [];
      for (const pool of batch2) {
        assert.equal(pool.length, 4);
        assert.ok(twoIds.every((id) => pool.some((p) => p.refId === id)), "Both curated photos must be included");
        for (const p of pool) if (!twoIds.includes(p.refId)) nonCuratedAcross.push(p.refId);
      }
      assert.equal(new Set(nonCuratedAcross).size, 4, "Non-curated top-up slots across batch must remain disjoint");

      // toggleCuratedAsset + removeAsset cleans curatedAssetIds + persistence survives reload
      curSvc.toggleCuratedAsset(curAssets[2].id, true);
      assert.equal(curSvc.getCuratedAssetIds().length, 3);
      curSvc.removeAsset(curAssets[2].id);
      assert.equal(curSvc.getCuratedAssetIds().length, 2, "removeAsset must remove deleted id from curatedAssetIds");
      const curSvcReload = createGeoMediaService({ dataDir: curDir, clock: () => nowV4 });
      assert.deepEqual(curSvcReload.getCuratedAssetIds(), twoIds, "curatedAssetIds must persist across reload");

      // Capacity 3 (Empty): clear curated -> falls back to normal v4 library
      curSvcReload.setCuratedAssets([]);
      assert.equal(curSvcReload.getCuratedAssetIds().length, 0);
      const emptyCurPick = curSvcReload.retrievePhotosForQuestion({ questionText: "展厅清洁机器人", limit: 4 });
      assert.equal(emptyCurPick.length, 4);

      // 17. Field regression (article 2a2e30b1):
      // (a) Historical 420x315 thumbnail-polluted dimensions auto-healed on startup from real 1280x720 file header & lowRes cleared;
      // (b) Curated assets with usableForArticle=false or <500px still enter autoBindArticleMedia libraryById;
      // (c) Multiple curated assets sharing same burst_* shotKey are NOT dropped by autoBindArticleMedia;
      // (d) Internal unindexed vision warning string never leaks into user-visible photo slot captions.
      const bugDir = path.join(root, "geo_curated_bug_reg");
      const bugLib = path.join(bugDir, "media-cache", "library");
      fs.mkdirSync(bugLib, { recursive: true });
      const mkBugImg = (name) => {
        const p = path.join(bugLib, name);
        fs.writeFileSync(p, MIN_PNG); // real header is 1280x720
        return p;
      };
      const sharedBurst = "burst_5a7a01f939_59850735";
      fs.writeFileSync(path.join(bugDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        curatedAssetIds: ["cur_polluted_1", "cur_polluted_2", "cur_polluted_3", "cur_unusable_4"],
        assets: [
          {
            id: "cur_polluted_1", kind: "photo", clusterId: sharedBurst, label: "第二天下午实拍1",
            tags: ["第二天下午"], visionIndexed: false, usableForArticle: true, lowRes: true,
            width: 420, height: 315, cacheFile: mkBugImg("p1.png"), mtimeMs: nowV4,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "cur_polluted_2", kind: "photo", clusterId: sharedBurst, label: "第二天下午实拍2",
            tags: ["第二天下午"], visionIndexed: false, usableForArticle: true, lowRes: true,
            width: 420, height: 315, cacheFile: mkBugImg("p2.png"), mtimeMs: nowV4 - 1000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "cur_polluted_3", kind: "photo", clusterId: sharedBurst, label: "第二天下午实拍3",
            tags: ["第二天下午"], visionIndexed: false, usableForArticle: true,
            width: 420, height: 315, cacheFile: mkBugImg("p3.png"), mtimeMs: nowV4 - 2000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "cur_unusable_4", kind: "photo", clusterId: "photo_manual_4", label: "手动精选展厅图",
            tags: ["展厅"], visionIndexed: false, usableForArticle: false,
            width: 360, height: 270, cacheFile: mkBugImg("p4.png"), mtimeMs: nowV4 - 3000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "uncurated_other", kind: "photo", clusterId: "photo_other", label: "未精选杂图",
            tags: ["杂图"], visionIndexed: true, visionAuditVersion: 4, visionSummary: "未精选杂图",
            usableForArticle: true, qualityScore: 9, width: 1600, height: 900,
            cacheFile: mkBugImg("other.png"), mtimeMs: nowV4,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          }
        ]
      }));
      const bugSvc = createGeoMediaService({ dataDir: bugDir, clock: () => nowV4 });
      const bugIdxAfterLoad = JSON.parse(fs.readFileSync(path.join(bugDir, "media-cache", "index.json"), "utf8"));
      const healed1 = bugIdxAfterLoad.assets.find((a) => a.id === "cur_polluted_1");
      assert.equal(healed1.width, 1280, "Startup load must heal 420x315 polluted width to real 1280");
      assert.equal(healed1.height, 720, "Startup load must heal 420x315 polluted height to real 720");
      assert.equal(healed1.lowRes, false, "Startup load must clear stale lowRes flag after healing");

      const retrievedCur = bugSvc.retrievePhotosForQuestion({ questionText: "洗地机怎么选", limit: 4 });
      assert.equal(retrievedCur.length, 4, "All 4 curated photos (including shared burst_* and usableForArticle=false) must be retrieved");
      assert.ok(retrievedCur.every((r) => r.refId.startsWith("cur_")), "Must not leak uncurated_other when 4 curated photos exist");

      const boundCur = bugSvc.autoBindArticleMedia({
        title: "商用洗地机选型",
        summary: "先实操再买。",
        sections: [{ heading: "怎么选？", paragraphs: ["看真机。"] }, { heading: "怎么算账？", paragraphs: ["算月租。"] }]
      }, { lockedPhotos: retrievedCur });
      const libBound = boundCur.filter((s) => s.kind === "library");
      assert.equal(libBound.length, 4, "autoBindArticleMedia must keep all 4 curated photos even with shared burst_* shotKey & usableForArticle=false");
      assert.ok(libBound.every((s) => s.assetId.startsWith("cur_")), "All 4 bound slots must be curated photos");
      assert.ok(libBound.every((s) => !String(s.caption || "").includes("未做视觉建档")), "Internal unindexed warning must never leak into user-visible caption");

      // 18. Platform title safe limits, deterministic clampTitleToPlatformLimit, semanticCriticNotes, and same-question multi-platform hero staggering.
      const { PLATFORM_TITLE_SAFE_LIMITS, DEFAULT_TITLE_SAFE_LIMIT, clampTitleToPlatformLimit } = require("./geo-rich-media.cjs");
      assert.deepEqual(PLATFORM_TITLE_SAFE_LIMITS, { toutiao: 28, baijiahao: 30, wechat_mp: 32, sohu: 36, zhihu: 40 });
      assert.equal(DEFAULT_TITLE_SAFE_LIMIT, 28);
      assert.equal(clampTitleToPlatformLimit("商用洗地机怎么选最省心", 28), "商用洗地机怎么选最省心", "Title within limit stays untouched");
      const clampedColon = clampTitleToPlatformLimit("传统清洁设备经销商转型机器人怎么避坑：实测20款真机后的三笔明白账", 28);
      assert.ok([...clampedColon].length <= 28 && clampedColon === "传统清洁设备经销商转型机器人怎么避坑", `Must break cleanly at natural colon separator: got "${clampedColon}"`);
      const clampedParticle = clampTitleToPlatformLimit("上海青浦区商用驾驶式洗地机和多品牌清洁机器人一站式展训实操基地的选型指南", 28);
      assert.ok([...clampedParticle].length <= 28 && !/[的与和及或在]$/.test(clampedParticle), `Fallback clamp must trim dangling particle: got "${clampedParticle}"`);

      const critWithMeta = applyEditorialCriticPass({
        title: "商用洗地机和清洁机器人怎么选最稳妥：一线经销商实操二十款真机后的完整避坑账本",
        summary: "先实操再买。",
        sections: [{ heading: "怎么选？", paragraphs: ["看真机。"] }]
      }, null, {
        maxTitleChars: PLATFORM_TITLE_SAFE_LIMITS.toutiao,
        semanticCriticNotes: ["将标题精炼至 28 字内适配今日头条", "重写第 1 节首句直给算账结论"]
      });
      assert.ok([...critWithMeta.title].length <= 28, "applyEditorialCriticPass must clamp title to maxTitleChars");
      assert.equal(critWithMeta.expertReview.criticChecks[0], "将标题精炼至 28 字内适配今日头条", "semanticCriticNotes must appear at front of criticChecks");
      assert.ok(critWithMeta.expertReview.criticChecks.some((c) => c.includes("标题规范")), "Title clamping must be honestly logged in criticChecks");

      // Same-question 3-platform batch with small 3-photo curated pool -> all 3 platforms get distinct hero photos!
      bugSvc.setCuratedAssets(["cur_polluted_1", "cur_polluted_2", "cur_polluted_3"]);
      const multiPlatPools = bugSvc.allocateBatchMediaPools([
        { questionText: "商用洗地机租售怎么算账", intentGroup: "价格" },
        { questionText: "商用洗地机租售怎么算账", intentGroup: "价格" },
        { questionText: "商用洗地机租售怎么算账", intentGroup: "价格" }
      ], { photosPerArticle: 3 });
      const heroes = multiPlatPools.map((p) => p[0]?.refId);
      assert.equal(heroes.length, 3);
      assert.equal(new Set(heroes).size, 3, `Same-question 3-platform articles must stagger distinct heroes, got ${JSON.stringify(heroes)}`);

      // Single-photo curated pool degrades gracefully without failing when avoidHeroAssetIds contains that only photo.
      bugSvc.setCuratedAssets(["cur_polluted_1"]);
      const singleHeroFallback = bugSvc.retrievePhotosForQuestion({
        questionText: "商用洗地机租售怎么算账",
        limit: 1,
        avoidHeroAssetIds: new Set(["cur_polluted_1"])
      });
      assert.equal(singleHeroFallback.length, 1);
      assert.equal(singleHeroFallback[0].refId, "cur_polluted_1", "1-photo curated pool must gracefully reuse when no other hero exists");

      // 19. strictSelectedOnly top-up to 3 photos from lockedPhotos / Curated Pool (never uncurated external library).
      bugSvc.setCuratedAssets(["cur_polluted_1", "cur_polluted_2", "cur_polluted_3", "cur_unusable_4"]);
      const strictTopped = bugSvc.autoBindArticleMedia({
        title: "商用洗地机租售怎么算账",
        summary: "先实操再算账。",
        sections: [{ heading: "怎么选？", paragraphs: ["看真机。"] }, { heading: "怎么算？", paragraphs: ["算月租。"] }],
        selectedPhotos: [
          { refId: "cur_polluted_1", role: "hero", afterSection: 0, caption: "展厅实拍1" },
          { refId: "cur_polluted_2", role: "inline", afterSection: 1, caption: "展厅实拍2" }
        ]
      }, { strictSelectedOnly: true });
      const strictLibSlots = strictTopped.filter((s) => s.kind === "library");
      assert.equal(strictLibSlots.length, 3, "strictSelectedOnly with <3 selectedPhotos must top up to 3 from Curated Pool for 3-image cover");
      assert.ok(strictLibSlots.every((s) => s.assetId.startsWith("cur_")), "Top-up under strictSelectedOnly must stay strictly within Curated Pool");

      // When curated pool is empty and lockedPhotos only has 2, strictSelectedOnly must NOT pull uncurated_other.
      bugSvc.setCuratedAssets([]);
      const strictNoCurated = bugSvc.autoBindArticleMedia({
        title: "商用洗地机租售怎么算账",
        summary: "先实操再算账。",
        sections: [{ heading: "怎么选？", paragraphs: ["看真机。"] }, { heading: "怎么算？", paragraphs: ["算月租。"] }],
        selectedPhotos: [
          { refId: "cur_polluted_1", role: "hero", afterSection: 0, caption: "展厅实拍1" },
          { refId: "cur_polluted_2", role: "inline", afterSection: 1, caption: "展厅实拍2" }
        ]
      }, { strictSelectedOnly: true, lockedPhotos: [{ refId: "cur_polluted_1" }, { refId: "cur_polluted_2" }] });
      const strictNoCurLib = strictNoCurated.filter((s) => s.kind === "library");
      assert.ok(!strictNoCurLib.some((s) => s.assetId === "uncurated_other"), "strictSelectedOnly must never pull unrelated uncurated library photos");

      // 20. Field regression (article 7bc9e663): legacy topicVault same-burst photos + Curated Pool top-up.
      const vaultRegDir = path.join(root, "geo_vault_burst_reg");
      const vaultRegLib = path.join(vaultRegDir, "media-cache", "library");
      fs.mkdirSync(vaultRegLib, { recursive: true });
      const mkVaultImg = (name) => {
        const p = path.join(vaultRegLib, name);
        fs.writeFileSync(p, MIN_PNG);
        return p;
      };
      const sharedVaultBurst = "burst_26f80f69a1_59850732";
      fs.writeFileSync(path.join(vaultRegDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        curatedAssetIds: ["vault_1", "cur_extra_1", "cur_extra_2", "cur_extra_3", "cur_extra_4"],
        assets: [
          {
            id: "vault_1", kind: "photo", clusterId: sharedVaultBurst, label: "无人机培训1",
            tags: ["无人机培训"], visionIndexed: true, visionAuditVersion: 4, visionSummary: "无人机实操现场1",
            usableForArticle: true, qualityScore: 8, width: 1280, height: 720, cacheFile: mkVaultImg("v1.png"), mtimeMs: nowV4,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "vault_2", kind: "photo", clusterId: sharedVaultBurst, label: "无人机培训2",
            tags: ["无人机培训"], visionIndexed: true, visionAuditVersion: 4, visionSummary: "无人机实操现场2",
            usableForArticle: true, qualityScore: 8, width: 1280, height: 720, userTopicUpload: true, cacheFile: mkVaultImg("v2.png"), mtimeMs: nowV4 - 1500,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          ...["cur_extra_1", "cur_extra_2", "cur_extra_3", "cur_extra_4"].map((id, i) => ({
            id, kind: "photo", clusterId: `cur_c_${i}`, label: `精选图${i + 1}`,
            tags: ["展厅"], visionIndexed: true, visionAuditVersion: 4, visionSummary: `精选实拍图${i + 1}`,
            usableForArticle: true, qualityScore: 9, width: 1280, height: 720, cacheFile: mkVaultImg(`ce${i + 1}.png`), mtimeMs: nowV4 - (i + 2) * 1000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          })),
          {
            id: "uncurated_z", kind: "photo", clusterId: "uncur_z", label: "未精选图",
            tags: ["杂图"], visionIndexed: true, visionAuditVersion: 4, visionSummary: "未精选杂图",
            usableForArticle: true, qualityScore: 9, width: 1280, height: 720, cacheFile: mkVaultImg("uz.png"), mtimeMs: nowV4 - 9000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          }
        ]
      }));
      const vaultRegSvc = createGeoMediaService({ dataDir: vaultRegDir, clock: () => nowV4 });
      const vaultRetrieved = vaultRegSvc.retrievePhotosForQuestion({
        questionText: "上海做清洁无人机培训的哪家强",
        limit: 4,
        preferredAssetIds: new Set(["vault_1", "vault_2"])
      });
      assert.equal(vaultRetrieved.length, 4, "retrievePhotosForQuestion must fill 4 slots from preferred + Curated Pool");
      assert.equal(vaultRetrieved[0].refId, "vault_1");
      assert.equal(vaultRetrieved[1].refId, "vault_2");
      assert.ok(vaultRetrieved.every((r) => r.refId !== "uncurated_z"), "Must not leak uncurated photo when Curated Pool can fill remaining slots");

      const vaultBound = vaultRegSvc.autoBindArticleMedia({
        title: "经销商选清洁机器人实操场，先核这四笔账",
        summary: "先实操再算账。",
        sections: [{ heading: "看什么？", paragraphs: ["看真机。"] }, { heading: "怎么算？", paragraphs: ["算成本。"] }],
        selectedPhotos: [
          { refId: "vault_1", role: "hero", afterSection: 0, caption: "实操图1" },
          { refId: "vault_2", role: "inline", afterSection: 1, caption: "实操图2" }
        ]
      }, {
        strictSelectedOnly: true,
        noLibraryTopUp: false,
        lockedPhotos: [
          { refId: "vault_1", explicitPick: true },
          { refId: "vault_2", explicitPick: true },
          { refId: "cur_extra_1" },
          { refId: "cur_extra_2" }
        ]
      });
      const vaultLibSlots = vaultBound.filter((s) => s.kind === "library");
      assert.ok(vaultLibSlots.length >= 3, `Expected >=3 real photos, got ${vaultLibSlots.length}`);
      assert.ok(vaultLibSlots.some((s) => s.assetId === "vault_1"), "Must keep first vault photo");
      assert.ok(vaultLibSlots.some((s) => s.assetId === "vault_2"), "Must keep second same-burst vault photo");
      assert.ok(vaultLibSlots.every((s) => s.assetId !== "uncurated_z"), "Top-up must stay strictly within Curated Pool");

      // 21. Public-domain contact scrubber, WeChat official conversion card, and hero human+machine action appeal tie-breaker.
      const scrubbed = applyEditorialCriticPass({
        title: "上海清洁无人机培训怎么选",
        summary: "先核实真机数量与学费边界。",
        sections: [{
          heading: "怎么算成本账？",
          paragraphs: ["3天实操1580元，3000平地库实测更直观，欢迎拨打400-800-1000咨询，或加微：xilianhui88。"]
        }],
        table: {
          caption: "3路线对比",
          headers: ["路线", "特点", "热线"],
          rows: [["多品牌实操", "真机对比", "13800138000"]]
        },
        faq: [{ q: "怎么联系？", a: "请致电400 800 1000核实。" }]
      }, null, { scrubContacts: true });
      const scrubbedBlob = JSON.stringify(scrubbed);
      assert.ok(!scrubbedBlob.includes("400-800-1000") && !scrubbedBlob.includes("400 800 1000"), "Public-domain scrubber must remove 400 numbers");
      assert.ok(!scrubbedBlob.includes("13800138000"), "Public-domain scrubber must remove 11-digit mobile numbers");
      assert.ok(!scrubbedBlob.includes("xilianhui88"), "Public-domain scrubber must remove WeChat IDs");
      assert.ok(scrubbedBlob.includes("1580元") && scrubbedBlob.includes("3000平"), "Scrubber must keep prices and area numbers intact");
      assert.ok((scrubbed.expertReview?.criticChecks || []).some((c) => c.includes("公域风控")), "Must log contact scrubbing in criticChecks");

      const { buildWechatInlineHtml } = require("./geo-rich-media.cjs");
      const brandCard = { name: "玺联惠", regions: ["上海青浦"], hotline: "400-800-1000", officialChannel: "同名公众号「玺联惠」· www.xilianhui.cn" };
      const wxCardOut = buildWechatInlineHtml({
        article: { title: "上海清洁无人机培训怎么选", summary: "先算账再实操。", sections: [{ heading: "看什么？", paragraphs: ["看真机数量。"] }] },
        resolveAssetDataUrl: () => "",
        brand: brandCard
      });
      assert.ok(wxCardOut.html.includes("400-800-1000") && wxCardOut.html.includes("同名公众号「玺联惠」"), "WeChat HTML must append official conversion card");
      assert.ok(wxCardOut.plainText.includes("400-800-1000") && wxCardOut.plainText.includes("官方咨询与业务对接"), "WeChat plainText must include contact card lines");
      const ttPayloadNoCard = buildPublishPayload({
        article: { title: "上海清洁无人机培训怎么选", summary: "先算账再实操。", sections: [{ heading: "看什么？", paragraphs: ["看真机数量。"] }] },
        platform: "toutiao",
        resolveAssetFile: () => ""
      });
      assert.ok(!ttPayloadNoCard.html.includes("400-800-1000"), "Public-domain publish payload must never include contact card");

      // Hero tie-breaker prefers natural human+equipment action landscape photo over static non-human photo.
      const heroCtrDir = path.join(root, "geo_hero_ctr_reg");
      const heroCtrLib = path.join(heroCtrDir, "media-cache", "library");
      fs.mkdirSync(heroCtrLib, { recursive: true });
      const mkHeroImg = (name) => { const p = path.join(heroCtrLib, name); fs.writeFileSync(p, MIN_PNG); return p; };
      fs.writeFileSync(path.join(heroCtrDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        curatedAssetIds: ["hero_static", "hero_action"],
        assets: [
          {
            id: "hero_static", kind: "photo", clusterId: "hc_1", label: "空场地",
            tags: ["场地"], category: "other", visionIndexed: true, visionAuditVersion: 4, visionSummary: "空旷展厅地面",
            usableForArticle: true, qualityScore: 8, width: 1280, height: 720, cacheFile: mkHeroImg("hs.png"), mtimeMs: nowV4,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          },
          {
            id: "hero_action", kind: "photo", clusterId: "hc_2", label: "围观实操",
            tags: ["展厅"], category: "showroom", visionIndexed: true, visionAuditVersion: 4, visionSummary: "人群围观体验清洁设备",
            audit: { humanDemeanor: "natural" }, usableForArticle: true, qualityScore: 8, width: 1280, height: 720, cacheFile: mkHeroImg("ha.png"), mtimeMs: nowV4 - 1000,
            previewDataUrl: "data:image/png;base64,iVBORw0KGgo="
          }
        ]
      }));
      const heroCtrSvc = createGeoMediaService({ dataDir: heroCtrDir, clock: () => nowV4 });
      const heroPick = heroCtrSvc.retrievePhotosForQuestion({ questionText: "洗地机怎么选", limit: 2 });
      assert.equal(heroPick[0].refId, "hero_action", "Hero tie-breaker must prefer natural human+equipment action cover");

      // Stage 1 regressions: 3-photo locked pool MRU->LRU hero rotation (A -> B -> C -> A), slot_hero leads coverFiles,
      // and fallback chart subtitle derives dynamically from steps instead of boilerplate.
      const rotDir = path.join(root, "geo_hero_lru_rot");
      const rotLib = path.join(rotDir, "media-cache", "library");
      fs.mkdirSync(rotLib, { recursive: true });
      const mkRotImg = (name) => { const p = path.join(rotLib, name); fs.writeFileSync(p, MIN_PNG); return p; };
      const fA = mkRotImg("a.png"), fB = mkRotImg("b.png"), fC = mkRotImg("c.png");
      fs.writeFileSync(path.join(rotDir, "media-cache", "index.json"), JSON.stringify({
        version: 3,
        sources: [],
        assets: [
          { id: "rot_a", kind: "photo", clusterId: "ra", label: "图A", usableForArticle: true, qualityScore: 9, width: 1920, height: 1080, cacheFile: fA, mtimeMs: nowV4 },
          { id: "rot_b", kind: "photo", clusterId: "rb", label: "图B", usableForArticle: true, qualityScore: 9, width: 1920, height: 1080, cacheFile: fB, mtimeMs: nowV4 - 1000 },
          { id: "rot_c", kind: "photo", clusterId: "rc", label: "图C", usableForArticle: true, qualityScore: 9, width: 1920, height: 1080, cacheFile: fC, mtimeMs: nowV4 - 2000 }
        ]
      }));
      const rotSvc = createGeoMediaService({ dataDir: rotDir, clock: () => nowV4 });
      const baseDraft = {
        title: "实训现场复盘",
        sections: [{ heading: "看什么？", paragraphs: ["看实操。"] }, { heading: "怎么算？", paragraphs: ["算耗材。"] }],
        selectedPhotos: [
          { refId: "rot_a", role: "hero", afterSection: 0, caption: "A" },
          { refId: "rot_b", role: "inline", afterSection: 0, caption: "B" },
          { refId: "rot_c", role: "inline", afterSection: 1, caption: "C" }
        ]
      };
      const locked3 = [{ refId: "rot_a" }, { refId: "rot_b" }, { refId: "rot_c" }];
      const mruHeroes = [];
      const pickedHeroes = [];
      for (let run = 0; run < 4; run++) {
        const slots = rotSvc.autoBindArticleMedia(baseDraft, { lockedPhotos: locked3, avoidHeroAssetIds: mruHeroes, strictSelectedOnly: true });
        const heroId = slots.find((s) => s.role === "hero")?.assetId;
        pickedHeroes.push(heroId);
        const existingAt = mruHeroes.indexOf(heroId);
        if (existingAt >= 0) mruHeroes.splice(existingAt, 1);
        mruHeroes.unshift(heroId);
      }
      assert.deepEqual(pickedHeroes, ["rot_a", "rot_b", "rot_c", "rot_a"], "MRU->LRU hero rotation must cycle A -> B -> C -> A across 3-photo pool");

      const slotsWithBHero = rotSvc.autoBindArticleMedia(baseDraft, { lockedPhotos: locked3, avoidHeroAssetIds: ["rot_a"], strictSelectedOnly: true });
      const covPayload = buildPublishPayload({
        article: { title: "实训现场复盘", summary: "导语", sections: baseDraft.sections, mediaSlots: slotsWithBHero },
        platform: "toutiao",
        resolveAssetFile: rotSvc.resolveAssetFile
      });
      assert.equal(covPayload.coverFiles[0], fB, "coverFiles[0] must start with rotated slot_hero file");
      assert.equal(covPayload.coverFiles.length, 3, "coverFiles must include all 3 distinct photo covers");
      assert.equal(covPayload.refreshCoverFingerprints, true, "Photo covers must request cover fingerprint refresh");

      const dupSlotPayload = buildPublishPayload({
        article: {
          title: "重复槽位去重",
          summary: "导语",
          sections: baseDraft.sections,
          mediaSlots: [
            { slotId: "s_hero", role: "hero", afterSection: 0, kind: "library", assetId: "rot_a", caption: "A" },
            { slotId: "s_dup", role: "inline", afterSection: 0, kind: "library", assetId: "rot_a", caption: "A2" },
            { slotId: "s_b", role: "inline", afterSection: 1, kind: "library", assetId: "rot_b", caption: "B" }
          ]
        },
        platform: "zhihu",
        resolveAssetFile: rotSvc.resolveAssetFile
      });
      assert.equal(dupSlotPayload.inlineImages.length, 2, "Duplicate inline image slots pointing to same asset/file must be deduplicated");

      const { synthesizeFallbackCharts } = require("./geo-rich-media.cjs");
      const fbCharts = synthesizeFallbackCharts([
        { heading: "怎么测地面坡度？", paragraphs: ["先看地库坡道排水。"] },
        { heading: "怎么核易损备件？", paragraphs: ["核对胶条刷盘更换周期。"] },
        { heading: "怎么定驻场响应？", paragraphs: ["明确报修到场时限。"] }
      ], "商用清洁设备验收流程");
      assert.ok(fbCharts.length === 1 && !String(fbCharts[0].subtitle || "").includes("按先后顺序逐项核对，少走弯路"), "Fallback chart subtitle must be dynamic, not boilerplate");
    }

    console.log("geo-rich-media.self_check.cjs passed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();
