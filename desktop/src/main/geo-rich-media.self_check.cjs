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
      assert.ok(publishedPayloads[0].richPayload.coverFiles.length >= 2);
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
        { id: "vid_f1", kind: "video_frame", clusterId: "vid_same_clip", usableForArticle: true, label: "同视频画面1洗地机", tags: ["洗地机"], qualityScore: 8, width: 1920, height: 1080, cacheFile: dummyImg, mtimeMs: nowMs, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        { id: "vid_f2", kind: "video_frame", clusterId: "vid_same_clip", usableForArticle: true, label: "同视频画面2洗地机", tags: ["洗地机"], qualityScore: 8, width: 1920, height: 1080, cacheFile: dummyImg, mtimeMs: nowMs, previewDataUrl: "data:image/png;base64,iVBORw0KGgo=" },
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
      const repRes = await mediaRepair.repairAssetDimensions();
      assert.equal(repRes.repaired, 1, "repairAssetDimensions must repair width/height=0 PNG");
      const repSnap = mediaRepair.publicSnapshot();
      assert.ok(repSnap.assets[0].width > 0 && repSnap.assets[0].height > 0, "Repaired asset must have non-zero width/height");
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
    }

    console.log("geo-rich-media.self_check.cjs passed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();
