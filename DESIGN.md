# Design（客户可见角色与界面约定）

本文为 `PRODUCT.md` + `DESIGN.md` + `SECURITY.md` 规范三件套中的设计约定，仅汇总仓库现有事实（来源：[PRODUCT.md](PRODUCT.md)、[docs/agent-roster.md](docs/agent-roster.md)、[desktop/src/shared/role-appearance.json](desktop/src/shared/role-appearance.json)、[docs/design/login-surface.md](docs/design/login-surface.md)、[PROJECT_STATUS.md](PROJECT_STATUS.md)）。能力与验收状态以 [PROJECT_STATUS.md](PROJECT_STATUS.md) 为准。

## 1. 品牌与登录页

- **品牌名**：玺联惠（`xilianhui-logo.jpg`，640×640 方形企业 LOGO，完整等比例显示）。
- **登录页画面**：保留用户最终指定的原图 `desktop/public/agent-characters/login-reference.png`（含三位搭档、纱帘、标题与摄影质感），仅用 CSS 显示标题与人物画面；授权码、登录按钮、密码显隐与错误反馈均为真实 DOM 控件，窗口控制保留系统原生。
- **登录页专属配色**：酒红、暖金、米白仅限登录页使用，不污染工作台全局主题。

## 2. 六位功能伙伴（单一事实源：`desktop/src/shared/role-appearance.json`）

角色名字支持用户修改，人物名称与业务路由、任务数据解耦；历史角色名仅作兼容别名保留。

| 默认名 | `roleId` | 主模块（以 `role-appearance.json` 为准） | 默认主色 (`accent` / `strong`) | 浅底 (`surface` / `soft`) | 可选外观 |
| --- | --- | --- | --- | --- | --- |
| 小微 | `agent` | 微信拓客 | `#7c3aed` / `#5b21b6` | `#f3ecfe` / `#f8f4ff` | 经典小微 / 热情相迎 / 随时在线 |
| 小影 | `production` | 短视频获客 | `#c91429` / `#9e0f22` | `#fbeff2` / `#fff5f6` | 经典小影 / 灵感手记 / 创作时刻 |
| 小绘 | `operations` | 产品详情图 | `#4f46d8` / `#3730a3` | `#f0effc` / `#f7f6ff` | 经典小绘 / 增长伙伴 / 连接更多 |
| 小睿 | `business` | GEO 精准获客 | `#9a5b13` / `#6e3f0b` | `#fbf3e7` / `#fffaf2` | 小睿 |
| 小禾 | `materials` | 场景素材库 | `#356e48` / `#234c31` | `#ecf6ee` / `#f4fbf6` | 小禾 |
| 小丽 | `tutorials` | 账号矩阵（兼操作教程入口历史别名） | `#2b678c` / `#1d4a66` | `#ecf4fa` / `#f4f9fd` | 小丽 |

## 3. 核心交互与布局原则

1. **三步主流程优先**：短视频创作坚持“素材与需求 → 确认文案 → 制作与成片”，高级设置（声音、配乐、品牌、内部处理阶段）折叠呈现；已选素材可预览、移除，始终显示总数。
2. **共享工作台 `AgentStage`**：场景效果视频、线索视频混剪、产品详情图三个模块共用 AI 工作台（详情图嵌入页为原生 JS 版），如实展示每步状态、失败点与重试入口，不编造假进度。
3. **桌宠小玺三级自适应悬浮窗**：
   - 大屏：完整小玺 + 常驻原地更新进度卡（滚动显示最近 3 步）。
   - 中等屏（`1278~1531px`）：右下角紧凑小玺 + 头顶精简进度卡（任务中禁止拖到微信上方）。
   - 窄屏 / 高缩放（`< 1278px`，如 `1260×840 @ 200%`）：顶部 `30px` 穿透细条 + 防截屏，或退回 Windows 通知区。
   - 任何新增长耗时功能必须登记到 `sprite-activity.cjs` 的 `SPRITE_FEATURES`。
4. **产品详情图配色**：提供 10 套专业配色（底/辅/强调三色 6:3:1 色卡选择），旧 4 套仅保留给历史任务。
5. **短视频包装模板**：一比一复刻爆款的三套模板为默认「标题签」（红底斜体标题签）、「红条标题」、「宋体标题」（内嵌 Noto Serif SC 900 常用字子集）；字幕一行一页（大字 10 字宽，普通 14 字宽）。
6. **可读性与无障碍**：支持键盘操作、明确的状态文字与足够对比度；禁止仅靠颜色区分任务状态（成功、失败、结果不明 `outcome_unknown` 必须同时有文字/状态说明）。
7. **不透明 ID 边界**：前端渲染层仅接触不透明 ID，不展示本地真实文件路径。
