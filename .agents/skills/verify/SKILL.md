---
name: verify
description: "日常修改 xiaoxi-active-touch（AI短视频获客桌面端/服务）后的出厂自验流程。除纯文档改动外，交付前必跑；正式发版另走 release-internal。"
---

# 桌面端日常出厂质检（Verify）

所有命令默认在 `desktop/` 目录运行，测试产物统一归入 `D:\.xiaoxi-build\qa-runs` 独立子目录，严禁触碰 `%APPDATA%\xiaoxi-active-touch-delivery` 与真实微信外发（含微信文件传输助手）。

> **强制环境变量（PowerShell）**：本机 `localhost` 解析到 `::1` 会触发 `ECONNREFUSED`，运行所有构建与自检前必须先设置：
> ```powershell
> $env:NODE_OPTIONS="--dns-result-order=ipv4first"
> ```

1. **定向自检与红线校验**
   - 必跑：`npm.cmd run check:affected`、`npm.cmd run check:clean-runtime`、`npm.cmd run check:edition-boundaries`。
   - 涉及 DeepSeek / 网关客户端时：`npm.cmd run check:deepseek-api`、`npm.cmd run check:provider-gateway`。
   - 涉及提示词或 `server/provider-gateway/prompt-library.json` 时：
     - 运行 `node scripts/prompt-library-sync.cjs --check`，确认两端 sidecar 与 `src/shared/prompt-sizes.cjs` 长度表与库一致（更改提示词须遵循**先部署网关再发软件**）。
     - 在 `server/provider-gateway/` 运行 `py -m unittest discover -s . -p "test_*.py"`（注：本机 `python` 命令可能指向 Windows Store 占位程序，优先使用 `py`）。
   - 涉及主进程、API 网关、存储升级或跨模块公共逻辑时，加跑：`npm.cmd run check:self`。
   - 涉及产品详情图时，加跑：`npm.cmd run check:product-detail-e2e`。
   - 涉及 Remotion 打包或 GEO 真实数据时，按需加跑：`npm.cmd run check:remotion-runtime`、`npm.cmd run verify:geo`。
   - *防坑说明*：工作区尚有未提交改动时分步运行上述命令；`npm.cmd run check:local` 要求干净 Git 提交，仅在提交后出正式回执时使用。
2. **测试构建验证**
   - 运行 `npm.cmd run build:test`，确认渲染层与打包前置检查零报错。
3. **隔离界面与破坏性边界实测**
   - 改了界面或交互时，用浏览器预览或隔离测试实例核对真实画面并截图自查。
   - 主动撞击以下业务边界：
     - **桌宠进度**：新增或修改长耗时功能，是否已接入 `desktop/src/main/sprite-activity.cjs` 的 `SPRITE_FEATURES`（漏接会导致自检不过或用户以为卡死）。
     - **暂停与迟到回执**：任务暂停/取消后才返回的迟到回执，是否确保**不重发**已成功项、结果不明项留待核对而不误记为成功。
     - **空输入与异常恢复**：空素材、接口超时或中途取消后，已有草稿与已完成阶段是否保留可继续。
4. **大白话证据汇报**
   - 向负责人明确列出：跑了哪些检查命令、构建与实测结果、查看过的界面截图，以及哪些需要真机微信或内测环境进一步验证。

## 参考基准（2026-12-24 开发机离线实测，v1.4.40）

| 命令 | 结果 | 耗时 | 说明 |
| --- | --- | --- | --- |
| `npm.cmd run check:clean-runtime` | pass (0) | 1.85s | `clean-runtime check passed` |
| `npm.cmd run check:edition-boundaries` | pass (0) | 0.91s | `edition boundary self-check passed` |
| `npm.cmd run check:deepseek-api` | pass (0) | 0.49s | `deepseek-api self-check passed` |
| `npm.cmd run check:provider-gateway` | pass (0) | 0.76s | `provider-gateway-client self-check passed` |
| `node scripts/prompt-library-sync.cjs --check` | pass (0) | 0.21s | `prompt size tables match the library` |
| `npm.cmd run check:self` | pass (0) | 382.92s | 223/223 项通过（含 `typecheck` 116 renderer + 27 checkjs 0 错误） |
| `npm.cmd run build:test` | pass (0) | 3.99s | Vite 5.4.21，1740 modules，2.68s（含大 chunk >500kB 与 CJS API 弃用告警） |
| `py -m unittest discover -s . -p "test_*.py"` (`server/provider-gateway`) | pass (0) | 95.33s | 143/143 项通过（unittest 计时 94.749s） |
