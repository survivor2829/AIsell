# 安全边界与不可逆红线（Threat Model）

AI 在本项目自动执行与日常清理时，在本地隔离测试环境内可放手运行自检，但以下红线严禁越界：

## 1. 客户环境与数据物理隔离
- **测试/交付双目录隔离**：日常开发、预览与 `verify` 只能使用测试目录（`%APPDATA%\xiaoxi-active-touch-test\data`）与独立验收目录 `D:\.xiaoxi-build\qa-runs`；**严禁**读写或清理正式交付目录 `%APPDATA%\xiaoxi-active-touch-delivery\data`。
- **客户隐私保护**：不得向外部模型、日志、截图或源码包传入真实客户联系人、聊天记录或业务账本。

## 2. 密钥与进程路径隔离
- **前端零真实路径**：渲染层（Renderer）只接触不透明 ID；本地真实文件路径只允许留在 Electron 主进程与本地 sidecar 服务。
- **密钥不入库不入包**：`deepseek-api-key.bin`（`safeStorage` 加密）、APIMart Key、服务器 SSH 密钥与 `.env` 严禁进入 Git 提交、构建产物或便携包。

## 3. 真实微信与客户发布红线（未经当次明确授权严禁执行）
- **微信安全**：默认离线与只读诊断优先；未经负责人当次明确授权，严禁操纵真实个人微信外发消息、批量触达或更改线上策略。
- **禁用文件传输助手试跑**：长期决定不做“自动给微信文件传输助手发消息试跑”，自验与回归不得以此作为默认探针。
- **双通道发版铁律（Release Train）**：已发给客户的版本无法撤回。多件事在本地开发与验收完成后合并，再按 `.agents/skills/release-internal/SKILL.md` 先发 `beta` 内测并读回验签；未经负责人在 `beta` 试用确认并明确同意时间，**严禁**发布到 `test`（客户正式通道）或替换官网完整安装包。

## 4. 云端提示词库保护（`prompt-library.json`）
- **正文不出包**：给模型的提示词正文集中存于服务端 `server/provider-gateway/prompt-library.json`；桌面端和两个 sidecar 仅携带占位符 `⟦xiaoxi-prompt:id@v⟧` 与字节/字符长度表（由 `desktop/scripts/prompt-library-sync.cjs` 同步生成）。严禁将完整提示词原文写回客户端源码或发布包。
- **先网关、后客户端**：新增或修改提示词时，须先部署含对应 `id@v` 的网关（能力清单报告 `prompt_library`）并验证通过，再发布依赖该编号的客户端；未知编号会在转发前拦截、不扣费。
- **注入隔离**：好友消息、朋友圈、联系人名等外部数据进入请求前须剥离伪造的编号标记，按长度限制的字段以展开后原文长度为准。

## 5. 禁删资产保护区（重构与清技术债必读）
- 严禁删除用户原始视频/图片素材、`recovery-backup-*`、正式回滚证据、历史故障样本（`docs/failure-evidence.md` 关联证据）以及 `product-detail` / `content-engine` / `remotion` sidecar 固定运行时构建链路。
