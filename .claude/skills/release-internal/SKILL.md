---
name: release-internal
description: 发布 AI获客 内部更新的固定流程。用于用户已授权的内部更新。
---

# 内部更新 SOP

每次更新都走这一条路，顺序不变、不换别的命令。细节和例外见 `docs/internal-release.md`。

1. **分支**：从最新 `main` 拉任务短分支。
2. **改动**：只改本次范围；长耗时的新功能要接桌宠进度（`sprite-activity.cjs` 的 `SPRITE_FEATURES`，漏接自检不过）。
3. **版本三件套**
   - `desktop/package.json` 和 `package-lock.json`（两处）递增版本号。
   - `customer-release-notes.json` 写客户听得懂的话，第一条是最大亮点，未验证的写进 `limitations`。更新弹窗、公告页、等待页都由它自动生成，不用另外写。
   - `customer-release-dates.json` 写 `YYYY-MM-DD HH:mm`（北京时间），`docs/project-status-history.md` 顶部加一条本版记录；只有能力或验证状态变了才改 `PROJECT_STATUS.md`（当前状态）。
4. **本机验证**：相关自检 + `npm.cmd run build:test`；界面改动用临时实例看真实页面，不碰用户数据。微信相关先在开发机测试号实测。
5. **独立审查**：`code-review`，修掉确认的问题。
6. **CI**：推分支开 PR。只有 Electron 下载 504 这类网络失败才重跑失败项，别的失败先修。`gh pr checks` 全绿才往下走，同一分支不要同时挂两个重试循环。
7. **合并**：`gh pr merge <N> --merge --delete-branch`。
8. **打包发布**：在 `desktop/` 运行 `npm.cmd run release:sop -- --build-only`。本机验收后，执行 `npm.cmd run release:sop -- --publish-only --channel beta` 把同一制品先发到内测通道并读回验签（用户 2026-12-23：先内部测试，确认没问题，再在固定时间发给客户；不得直接发 `test`）。完整包两步均加 `--full`。失败就停下看原因，不换整包、不绕过。
   完整安装包（`--full`）只支持 `test` 通道，不能发到 `beta`：先把构建出的安装包拿到内部电脑手动安装试用，用户确认后再按下一条发给客户。
   **发给客户**：用户在 beta 上试过并确认时间后，另行取得同意，再用 `--publish-only` 把同一制品发到 `test`（客户）。征求同意时写明 beta 上测了什么、没测什么。已发给客户的版本撤不回，只能用更高版本号再发。
9. **交付**：构建、自检、发布读回、真实使用分别报告，没验的写没验。

**完整包同步官网**：版本进位到 `x.y.0`（`1.2.99` → `1.3.0`），或底座变了必须出完整包（如换 FFmpeg）时，用 `release:sop -- --full`，并把这个完整安装包换到官网 `https://www.xilianhui.cn/huoke/`，页面大小和版本号一起改，换完核对大小和 SHA-256（用户 2026-11-20：以后完整包都同步官网，新客户下载就是最新版）。其余版本只发增量。官网是给新客户下载的，更新服务器 `115.159.88.100` 是软件自动更新用的，两者不同。客户看得到的“测试版”字样已去掉（快捷方式名要等装了完整包才生效），内部身份（应用 ID、安装目录、程序文件名、数据目录）不动。详见 `docs/internal-release.md`「官网完整安装包」。

需要另外获得用户同意：正式客户频道、付费调用、服务器部署、新的真实微信操作。
