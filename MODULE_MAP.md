# 模块边界

本文只说明代码职责和状态归属，不记录功能是否通过验收；当前能力与验证结果只看 `PROJECT_STATUS.md`。

## 版本（edition）命名

名字是历史遗留，含义以这里为准（用户 2026-11-13 决定不改名，避免动更新链路）：

| 代码里的名字 | 实际是什么 |
|---|---|
| `test` 构建 → `development` 版（`DEVELOPMENT_EDITION`、`developmentEdition`、`dist-development`、`preload.dev.cjs`） | **所有客户正在用的版本**（test 更新频道）。判断「客户看不看得到」不能看 `DEVELOPMENT_EDITION`，要看界面实际是否渲染或调用 |
| `delivery` 构建 → `pilot` 版（`dist-pilot`、`preload.cjs`） | 预留的正式客户版本，当前没有发布 |
| `rpa/active_touch/*.dev.cjs` | 在正式驱动之上的**真实发送 / 朋友圈动作层**（如核对当前微信号、真实点击发送），客户每天在用；`.dev` 不表示开发专用。打包时只被排除出 delivery 版 |
| `preload.dev.cjs` | 内容与 `preload.cjs` 相同，存在与否就是 `edition.cjs` 判断 development 版的依据，不能删 |

## 代码边界

| 区域 | 职责 | 不应承担 |
|---|---|---|
| `desktop/src/renderer/` | React 页面、用户输入、状态展示和 IPC 调用 | 业务发送决策 |
| `desktop/src/renderer/App.tsx`、`styles.css` | 左侧整栏拥有导航滚动，内部菜单保留自然高度；右侧content-card独立滚动 | 只让菜单中部接收滚轮；验收后留下与原生窗口不一致的模拟视口 |
| `desktop/src/main/` | Electron 生命周期、IPC、业务编排、DeepSeek、运行协调和数据目录注入 | 在页面组件中复制 RPA 逻辑；把单功能状态写进共享适配配置 |
| `desktop/src/main/map-acquisition*`、`acquisition-workbench-scope.cjs` | 高德独立会话、串行采集、任务名单及渠道商账号隔离；地图数据保存在账号目录 | 推断采购需求、自动联系客户、混入精准/GEO或微信发送状态 |
| `desktop/src/main/keyword-acquisition*`、`douyin-browser-adapter.cjs` | 旧版抖音关键词模块（导航已无入口，现役实现见下方 `social-acquisition*`）：独立关键词任务、线索、会话及发送账本；官方网页观察和受约束私信适配 | 依赖内容引擎启动；猜测账号、私信归属或发送成功；自动重发未知结果 |
| `desktop/src/main/social-accounts*`、`social-browser.cjs`、`renderer/SocialAccountsPanel.tsx`、`DistributionPage.tsx` | 一键分发入口与平台账号中心：抖音/快手/视频号/小红书多账号；每个账号一个本机 Chrome（无则 Edge）资料目录，经 --remote-debugging-pipe 控制，扫码后只按登录 Cookie 是否存在识别状态 | 读取或保存 Cookie 值；改用内嵌 Electron 窗口登录（抖音会拒绝）；开调试端口；登录期间接管页面；删除账号不删资料目录 |
| `desktop/src/main/social-publish*`、`social-page.cjs`、`renderer/SocialPublishPanel.tsx` | 一键分发：成片中心视频按「视频×账号」排队发布；各平台驱动在账号自己的 Chrome 资料目录里操作官方创作者后台（真实鼠标点击、闭合 shadow DOM 可达）；没有换封面步骤的平台（抖音/快手/小红书）上传 `social-cover-first.cjs` 做的「开头 0.1 秒是成片封面」副本，视频号在页面上换封面；点发布前核对标题和可见范围，点发布前落盘 clicked，结果以作品管理页核对为准 | 在点发布之后自动重发；结果不明时当作成功或失败；没核对表单就点发布；同账号并行开两个浏览器；把文件路径发给界面 |
| `desktop/src/main/social-acquisition*`、`social-acquire-drivers.cjs`、`social-capture.cjs`、`renderer/AcquisitionPage.tsx` | 精准获客 → 关键词获客：在抖音、快手账号自己的 Chrome 里按关键词搜视频、读评论（读取页面自己收到的 JSON，每个视频最多读 5 页，靠滚轮逐步翻页），按意向词/时间筛出线索、按人去重、导出表格；用户选定后给线索的评论点赞、关注线索（点前落盘、以平台回应为准、每天上限、提示频繁停到明天、结果不明不自动重做）；同行视频留言因被平台当广告屏蔽、风险高已下线；记录在 `social_acquisition/state.json`；平台弹验证就暂停并把窗口切到前面等用户自己点 | 绕过或伪装规避平台风控/验证码；自动替用户点验证；未经用户选定就点赞或关注；自动发评论或私信；已点赞的再点（会取消）；同账号并行开两个浏览器 |
| `desktop/src/main/geo-workbench*`、`geo-publish-drivers*`、`geo-preload.cjs`、`renderer/GeoPanel.tsx`、`renderer/GeoReport.tsx`（AI 曝光检测一页报告）、`renderer/GeoTrackPanel.tsx`（固定题库、文章效果） | 精准获客 → GEO推广（苹果极简版，用户 2026-11-26 选定）：首次三步（公司 → 客户问题 → 扫码）后进首页：四家 AI 圆环、提到你/引用你的文章/本月询盘、“今天要做的”一件事、每周比例、问题列表。AI 挑没提到你的问题写一周文章 → 用户整批确认（每篇的原文、账号、日期）→ 软件开着时按天分散发（8–22 点、每号每天最多 3 篇、到期一周没发就取消）；也可单篇确认后立刻发。体检按 AI 分开记下提到、排第一、引用的网站；四家都已接入（2026-11-26 真实验证），各家页面写法在 `geo-publish-drivers.cjs` 的 `ENGINE_PAGES`；DeepSeek 的登录只在网页存储里（`loginStorage`，由 `social-accounts.cjs` 读出）。询盘由用户手记来源。账号与一键分发分开（`geo_workbench/accounts/`），记录在 `geo_workbench/state.json`（含 `plan`、`inquiries`）。文章写法用服务器提示词 `geo.article_request.p2@2`。知乎、今日头条经真实发布确认；搜狐号、百家号应用户要求（2026-11-02）先开放并标为试用，未经真实发布，发后只报“已提交”，由用户在平台核对；百家号封面用标题现场生成。结果以平台页面为准：知乎到正式文章页，头条在作品列表看到这篇及其状态 | 编造公司事实、价格、数据或案例；未经用户确认发布；改文后沿用旧确认（整批确认也一样）；点发布后结果不明时自动重发；账号掉线时把计划里的文章换到别的账号发；替用户同意平台协议、声明「头条首发」或保留「发布得更多收益」；把未验证渠道的结果报成已发出；自动过验证 |
| `desktop/src/main/social-nurture*`、`social-nurture-stages.json`、`renderer/SocialNurturePanel.tsx` | 账号运营 → 养号（侧栏原「一键分发」改名「账号运营」：平台账号 / 养号 / 发布）：抖音按谷小智 8 天阶段表（数字全在 `social-nurture-stages.json`），点开始立即跑、之后软件开着就按段间隔自动继续（无固定开始时间），进页面先关抖音弹窗再进「推荐」逐条刷；一段刚开始就找不到页面元素时 2 分钟后重试一次、再失败暂停并写明原因；每段结束原因记在 `lastSegment`；分段在账号自己的 Chrome 里刷推荐/搜关键词、按当天区间分散点赞关注评论（同种不连做、同视频不重复），第 8 天第一段后把测试视频交给一键分发（只交一次）；搜索弹验证则该计划改刷推荐页、只和含关键词的视频互动；验证码停段并弹窗，当天两次停到明天；评论发出看不到即当天停评论；与发布共用账号互斥；每次失败带截图回传（`social_nurture`）；记录在 `social_nurture/state.json` | 自动过验证码；评论带联系方式或广告；同账号同时养号和发布；软件关着时运行或跳天 |
| `desktop/src/main/digital-human-*`、`reference-human-*`、`viral-*`、`renderer/NarrationSimplePage.tsx` | 数字人视频：本人口播（上传本人视频和声音、写稿、配音、生成、包装）与爆款文案库（扒取、提取原口播、发布、仿写/换一篇）；出片前可改稿，或「自己写一篇」（`startFromScript` 的 `own:true`，不编爆款来源）；`digital-human-provider.cjs`、`digital-human-audio.cjs` 是共用的网关请求与配音工具。图片数字人已于 2026-10-26 下线 | 向 renderer 暴露密钥或本地路径；重复提交结果不明的付费请求；把原口播全文发到客户电脑 |
| `content_engine/video_presentation.py`、`desktop/remotion-packaging/`、`VideoPresentation.tsx` | 两类视频共用的字幕时间、模板、成片封面和标题修改；生成结果仍由内容引擎登记 | 在封面失败时丢弃视频；修改标题时重新调用生图 |
| `desktop/src/main/auto-reply-ipc.cjs`、`auto-reply-{constants,text,diagnostics,state,contacts}.cjs` | 自动回复：控制器与 IPC 在 `auto-reply-ipc.cjs`；原因集合与数值、回复文字安全与 AI 决策规范化、诊断清洗与日志轮转、状态读取迁移与恢复、联系人别名与接待范围/限流/转人工文案分别在五个模块（2026-11-13 从 4377 行的单文件原样拆出），依赖方向自左向右 | 在模块之间复制规则；把可变运行状态（如已用点击令牌）放进拆出的模块 |
| `desktop/rpa/contact_sync/` | 读取微信联系人并输出规范化联系人清单 | 自动回复、主动触达或朋友圈动作 |
| `desktop/rpa/active_touch/` | 微信窗口观察/发送适配、主动触达状态机及测试版朋友圈执行器 | renderer 状态管理、API Key 持久化、跨业务混用发送账本 |
| `desktop/sidecars/product-detail/app/line_ocr.py`、`desktop/src/main/line-ocr-service.cjs`、`line-ocr-report.cjs`、`line-ocr-launch.cjs` | 触达聊天标题识字（PP-OCRv4 识别模型，跑在产品详情图运行时，回环+令牌），主进程按需启动并把地址交给微信脚本 | 读搜索下拉框或其他业务界面；把识字结果写日志 |
| `desktop/rpa/active_touch/powershell_host.cjs` | 只读微信观察（会话核对、发送前后快照、送达提示）共用的常驻 PowerShell，每次独立运行环境 | 点击、输入、发送；保存跨次执行的变量 |
| `desktop/src/main/touch-unreachable.cjs` | 按微信账号记下拉黑、删除过用户的联系人，供以后触达排除和统计 | 判断拉黑或删除（由送达提示识别）；跨账号共用 |
| `desktop/sidecars/product-detail/` | 产品详情图本地 sidecar、隔离工作台和用户数据迁移 | 向 renderer 暴露文件系统、密钥或任意本机进程能力 |
| `desktop/sidecars/content-engine/` | 原素材原地索引、媒体探测、素材版权/使用权状态、内容任务和成片登记 | 复制或删除用户原片；调用微信自动化或绕过 Electron 主进程 |
| `desktop/scripts/` | self-check、renderer 构建、便携包生成和包内检查 | 保存运行数据或作为 live 验收凭证 |
| `.github/workflows/ci.yml`、`desktop/scripts/build-internal-release.cjs`、`publish-cloud-release.cjs` | 提交后的自动检查、受控 Windows 完整候选包构建与内部测试频道发布；步骤见 `docs/internal-release.md` | 将 CI 通过当作用户验收；上传签名私钥；把内部制品发布到正式频道 |
| `desktop/scripts/self-check-groups.cjs`、`run-self-checks.cjs`、`ci-source-proof.cjs`、`release-ci-proof.cjs`、`internal-release-pipeline.cjs` | 完整检查分组与资源独占；实际合并全树/基线及原PR全部检查证明复用；等待现有CI后构建，候选验收后沿原入口发布 | 凭成功汇总或普通skipped放行；失配/缺证据仍复用；候选未验收自动发布 |
| `desktop/src/main/update-exit-maintenance.cjs`、`update-process-lock.cjs` | 后台准备同身份助手、独立复制Electron映射文件、退出就绪握手、父进程创建时间核对、与更新交接互斥后复用归属保留器 | 杀进程；删除未登记业务资料；把延期写成已完成 |
| `desktop/src/shared/role-appearance.json`、`desktop/src/renderer/role-appearance.ts`、`desktop/src/main/role-preferences.cjs` | 角色与形象共享目录；名字与形象校验、主进程原子持久化及相关工作区配色 | 用页面本地状态冒充保存成功；允许任意文件或远程地址作为形象 |
| `desktop/src/renderer/BusinessAssistantPage.tsx` | “精准获客”三入口共用目录：地图获客、关键词获客、GEO推广 | 将规划框架冒充已接通能力，自动联系客户 |
| `desktop/src/renderer/AgentHome.tsx`、`PhoneMatrixDemo.tsx` | 各员工人物首页（含账号运营小丽：手机矩阵、养号、一键分发）；手机矩阵操作示例录像，无在线手机时与「看示例」中播放 | 示例冒充真实手机状态；画面不在屏幕上时继续解码 |
| `desktop/src/shared/product-detail-examples.json`、`ProductDetailExamples.tsx` | 分类与示例媒体清单、仅显示有示例的分类；48×64小图横条按列排列，原三条左、新三条右，窄容器单列；按需查看原图 | 首屏读取全部长图，改变AI生成规则，管理用户业务素材 |
| `desktop/src/renderer/CustomerTools.tsx`、`desktop/src/renderer/CustomerPanel.tsx` | 顶栏公告、离线教程和对应功能跳转；公告只展示主进程已验证数据 | 下载或执行公告内容；从远程页面加载教程代码 |
| `desktop/src/renderer/XiaoxiSprite.tsx`、`MascotPet.ts`、`main/floating-progress-window.cjs`、`wechat-workflow-ipc.cjs` 的 sprite 部分 | 吉祥物悬浮窗：气泡展示真实任务状态；MascotPet 负责部件动画、自主动作和触摸反应；主进程只移动窗口（走动、拖动、下落）并上报光标 | 用闲聊覆盖任务进度；微信任务或联系人同步时走动；无动作时继续跑帧循环 |
| `desktop/src/main/sprite-activity.cjs`、`sprite-feeds.cjs` | 各功能进度翻译成桌宠的话；`SPRITE_FEATURES` 是功能登记表，新增长耗时功能必须在此登记，`sprite-activity.self_check.cjs` 会扫描主进程消息防漏接 |
| `desktop/src/main/space-pause-hotkey.cjs` | 微信拓客运行中「双击空格暂停」：只在可暂停时开一个低级键盘钩子进程，只认真人按的空格（忽略程序模拟按键、组合键、夹着别的键），微信在前台时吞掉空格防止写进草稿；触发后走与原暂停相同的 `pause()` | 记录按键内容；在没有任务运行时监听键盘；绕过「做完当前一步再停」直接杀发送进程 |
| `server/provider-gateway/accounts.py`、`renderer/AccountManagementPage.tsx`、`main/account-auth-ipc.cjs` | 账号的通用/一台电脑、按电脑记录登录和软件内账号管理；管理票据只在主进程，服务器每次校验管理员 | 在软件内授予管理员或修改其他管理员；在软件内充值；把手机号写入源码或日志 |
| `desktop/src/main/demo-mode-guard.cjs`、`demo-mode-channels.cjs`、`scripts/trial-channel-scan.cjs`、`renderer/TrialBanner.tsx`、`LoginScreen.tsx`（免费体验） | 共享体验账号（网关 `accounts.py` 的 `demo-experience`，付费请求一律 402）：主进程包住 `ipcMain.handle/on`，每个请求名在 `demo-mode-channels.cjs` 登记为放行 / 安静拒绝 / 拒绝并弹顾问卡，扫描器找出全部请求名、自检要求都已登记；每页顶部体验提示条 | 按请求名里的词猜能不能用；新增请求不登记；让体验账号设密码或花算力；把打开平台浏览器/发消息/操作手机当成读取 |
| `server/wx-share-signer/` | 官网微信分享卡片 JS-SDK 签名：只签 `www.xilianhui.cn/huoke` 地址，缓存 access_token/jsapi_ticket；部署在官网服务器容器 `aihuoke-wx-signer` | 把 AppSecret 写进代码、页面或日志；为别的网站签名 |
| `desktop/src/main/bootstrap.cjs`、`src/shared/launcher-contract.cjs` | 固定启动器信任核：选择、签名与JSON清单核验、单实例、启动尝试及干净进程回退 | 下载、备份和业务功能进入固定核；启动时全树读取文件内容 |
| `desktop/src/main/updater-bootstrap.cjs`、`component-*`、`update-*`、`download-verification.cjs` | 可增量更新器：准备回执、一次下载摘要、结构检查、助手、备份与已有保留器；assets保留静态媒体原路径 | 将prepared当作健康ACK；按版本较新清除未知备份；把媒体混入界面包 |
| `desktop/src/main/cloud-maintenance*`、`cloud-transport.cjs` | 测试版签名更新、公告缓存/已读状态、30 分钟元数据刷新；完整下载归属/延期重试、受同意控制的阶段诊断及受限 IPC | 上传聊天原文；把查看公告当成下载安装包；绕过正常退出流程安装 |
| `desktop/src/renderer/MixWidgets.tsx` | 线索视频混剪的四步条、制作进度环、做几条选择、成片逐条播放 | 在这里调用制作或扣费接口 |
| `desktop/src/renderer/SceneIcons.tsx` | 场景效果视频九大场景的彩色图标（颜色跟页面主题） | 新增场景只加图标不改 video-directors 的场景表 |
| `desktop/src/main/real-shoot-ai-director.cjs` | 场景效果视频·AI 导演（1.3.48 起页面默认）：按产品名/场所/卖点定镜头表，看图模型写每镜提示词与字幕并校验、改写水相关词；成片前 AI 逐镜检查（只报不重拍） |
| `desktop/src/main/scene-video-catalog.cjs`、`real-shoot-director.cjs`、`renderer/RealShootForm.tsx` | 场景效果视频·无人实拍（管线 v6）：设备类型/场景/地面/污物/卖点勾选表，每个卖点一个一镜到底镜头与一行字幕；页面勾选、产品图最多 3 张、倒计时 | 让客户写提示词；卖点字幕超过一行；替客户声称设备有某项能力（只按客户勾选） |
| `desktop/src/main/product-video-eta.cjs` | 场景效果视频剩余时间：各步骤默认耗时，按本机最近 20 次实际耗时取中位数校准（`timings.json`） | 等客户确认时显示倒计时；估算失败影响制作 |
| `desktop/src/renderer/CartoonAvatar.tsx` | 按种子生成的卡通头像（精准获客客户卡、吐槽中心帖子）；只决定颜色和小配饰 | 用真实头像或把手机号、姓名、安装编号当种子显示 |
| `desktop/src/main/feedback-*`、`desktop/src/renderer/FeedbackCenter.tsx` | 吐槽中心草稿、固定提交快照、独立发送队列、加密回执凭据、处理进度及日志诊断入口 | 将反馈提交视为持续自动上传授权；未收到回执即显示已进入服务端处理 |
| `desktop/sidecars/content-engine/content_engine/production_summary.py` | 完整数据库记录的业务制作归并、分类、统计和分页；与精确任务/候选查询配合恢复历史制作 | 截取前 N 条原任务再推算总数；改写历史失败或把同项目所有任务合为一项 |
| `desktop/sidecars/content-engine/content_engine/provider_usage.py` | 已接入供应商的真实请求开始/结果事件、上下文关联和用量汇总 | 记录提示词/正文/密钥；把缺失用量当零或自行推定账单金额 |
| `server/maintenance/` | 测试更新分发、诊断聚合、`feedback.py` 私有回执与处理状态，以及 SSH 隧道后台 | 公网列出反馈；接管微信操作、客户密钥或计费授权 |
| `server/provider-gateway/billing.py`、`desktop/src/renderer/BillingBadge.tsx` | 客户算力：网关按供应商返回的用量和服务器价格表记账（成本×1.3，1 元=4 万算力），开户送 2000 万；视频的调用按“视频编号”（`X-Xiaoxi-Billing-Job`）挂起，客户端回报成功才扣、失败或一天没回报不扣；余额 ≤0 拒绝新的付费请求（已开始的视频做完），后台可充值、看明细、设“不拦截”；顶栏显示余额 | 在客户端计算或保存余额；把估价当供应商账单；为扣费重发结果不明的请求 |
| `release/` | 从源码生成的便携目录与 ZIP | 手工修改后回灌源码或作为唯一真相 |

正常入口由 `wechat-workflow.cjs` 统一安排触达、朋友圈发布／互动和客户回复优先级，`wechat-workflow-ipc.cjs` 管理统一进度浮窗。各业务执行器完成一个工作单元后交还调度权，不把业务发送账本搬进协调层。朋友圈的 `moments-daily-automation.cjs` 仅保留旧独立模式；统一工作流接管时停止其调度，避免双重执行。

主动触达的 `touch-media.cjs` 在主进程校验并冻结图片；renderer 只接收不含路径的图片编号、文件名与缩略图。`touch-message-sequence.cjs` 编排话术、图片和网址，每段独立记录状态；`wechat_image_send.dev.cjs` 复用共享会话/输入框观察并处理图片草稿或预览。图片存入 `active_touch/message-images/`，逐段 CLI 状态和图片回执存入对应 `workflow-tasks/` 的 `message-parts/`，不与整体联系人完成记录混用。

## 共享微信适配边界

自动回复和主动触达共享同一组底层动作语义：定位窗口、固定左上角、观察会话、验证输入框、写入草稿、发送前复核、执行发送和验证结果。UIA 与视觉识别是可替换 adapter；一次事务选定一种证据链，不在中途拼接两套会话基线。

`wechat_window_driver.cjs` 统一筛选主窗口：微信 PID 归属、原生主窗口类/受约束渲染子窗口/已核实导航结构共同提供候选证据，多个主窗口保持歧义，不按面积任选。`src/shared/wechat-window-diagnostics.cjs` 只允许阶段、耗时、窗口类代码与数量进入日志和上报，禁止标题、联系人、路径及原始错误输出；后台接收白名单与客户端字段同步维护。

共享层可以保存：

- 微信版本、PID/HWND、窗口位置和 DPI。
- adapter 类型、视觉配置和最近一次适配诊断。
- 不含业务含义的会话观察证据。

共享层不能保存：

- 某条客户消息是否已回复。
- 某位联系人是否已主动触达。
- 某条朋友圈是否已点赞或评论。
- 业务任务的成功、失败或补发决定。

## 业务状态分离

运行根目录由 `desktop/src/main/runtime-data.cjs` 统一创建：

| 子目录或文件 | 权威状态 |
|---|---|
| `contact_sync/` | 联系人同步过程和诊断；同步后的规范化联系人清单写入 `active_touch/contacts.json`，供业务只读消费 |
| `active_touch/` | 主动触达任务快照、联系人清单、发送事务、结果账本和运行日志 |
| `auto_reply/` | 状态 v3、稳定消息 occurrence、exactly-once 去重、未知发送 occurrence 隔离和诊断；旧包 OCR 临时观察与频率事件不跨版本继承 |
| `moments/` | 朋友圈观察、帖子稳定标识、动作尝试、去重账本及独立的每日计划状态 |
| `wechat_workflow/` | 跨模块任务编号、排序、执行时间、汇总进度与最后展示任务；不保存正文、联系人快照或发送凭证 |
| `wechat_adapter/` | 共享微信窗口与 adapter 配置，不含业务结果 |
| `keyword_acquisition/state.json` | 关键词任务、来源评论、线索、会话、联系额度及逐次发送状态；独立抖音 session partition 不复用微信状态 |
| `social_accounts/state.json`、`social_accounts/profiles/<id>/` | 平台账号列表：平台、备注名、登录状态与时间，不含任何登录凭据；登录态只在各账号的浏览器资料目录内 |
| `social_publish/state.json` | 发布记录：视频、账号、标题文案、可见范围、状态（排队/进行中/等你验证/已点发布/已发出/结果不明/没有发出）与原因；点击发布前写入 clickedAt |
| `social_nurture/state.json` | 养号计划：账号、关键词、评论话术、开始时间、第 8 天测试视频、第几天、当天段数与目标/已做数量、异常次数、看过的视频标识（只存平台视频编号或作者+标题摘要）、动作记录 |
| `digital_human/` | 图片副本、可编辑草稿、预览版本确认、供应商操作编号与返回结果、基础视频；成片编号指向内容引擎 |
| `role-preferences.json` | 各角色已保存的名字和该角色有效形象 ID；共享目录定义默认值与可选范围 |
| `feedback/state.json` | 反馈草稿、不可变正文/诊断快照、当前 Windows 账户加密的回执凭据、投递重试和已收到的服务端状态 |
| `cloud-maintenance/state.json`、`cloud-maintenance/outbox.json` | 签名更新/公告缓存、已读状态、自动上报授权和独立自动诊断队列；不承担反馈状态 |
| `runtime_archive/` | 数据拆分或迁移前的证据归档，不作为现役状态读取 |
| `task-passports/` | 三个微信业务的阶段事件、失败三件套和批次总账单；仅运行数据，保留 30 天，不进入源码或发布包 |

各业务只能读取共享联系人或适配证据，不能读取另一业务的成功账本来决定自己的动作。迁移旧状态时先归档，再拆分；不得把朋友圈字段继续写回主动触达的 `state.json`。

计划正文和冻结素材保存在对应业务目录的 `planned_tasks/`、`planned_runs/`；接待范围保存在 `auto_reply/workflow-recipients.json`。统一界面仅投影各执行器返回的进度，不自行推测发送成功。

三个微信业务的任务护照原因码权威枚举位于 `desktop/src/main/task-passport-reason-catalog.cjs`，字段语义及派生关系见 `docs/reviews/2026-09-19-task-passport-reason-codes.md`。底层 `rule_id` 与业务 `reason_code` 分开保存，账单优先按具体规则号归类；缺失原因使用显式 `*_failure_reason_missing`，不回退为 `unknown`。

内容生产使用独立的 `product-detail/` 与 `content-engine/` 数据目录。前者保存产品详情图的数据库、上传、输出和缓存；后者保存素材索引、任务、成片登记和缓存设置。原始视频和图片只由素材索引记录位置、指纹、媒体信息与版权/使用权状态，始终留在用户原有磁盘位置。

`production_summary.py` 只读关联 `content_tasks`、批次、引导会话和运行记录（跳过 `dismissed_productions_v1` 里用户已清理的制作：只登记、不删原记录，1.2.60 升级时一次性清掉未完成制作），先按明确业务归属与重试关系归并，再分类和分页。首页及创作工作台共用该汇总口径；详情传原 `taskId`、批次/会话/运行 ID，历史候选在 SQL 的 `LIMIT` 之前按任务过滤。批次归档标记保留在原批次私有状态，已归档界面只读，不删除原任务或成片。

内容引擎数据目录中的 `provider-usage.jsonl` 是追加事件账本。`usage_scope` 传递任务、批次、运行和操作上下文；`ProviderRequest` 在真实请求前持久记录开始，随后记录结果、耗时和供应商已返回的指标。未结束的请求保留 `outcome_unknown`，缺失 token/字符/音频指标保留未知，金额由供应商账单确认。请求开始记录写入失败时，不继续发起该请求；账本不作为自动重试未知结果的许可。

反馈服务与自动诊断使用不同记录与授权语义。客户端仅将用户本次确认的文字和可选白名单诊断送往 `/v1/feedback`；服务端 `feedback.py` 保存凭据摘要和幂等内容摘要，只有持有对应回执凭据才能批量查询状态。处理状态只由回环管理后台修改；反馈附带的结构化诊断保存 30 天，到期清空该字段，反馈正文、状态和幂等凭据记录继续保留。

## 数据流

```text
renderer
  -> preload 暴露的最小 IPC
  -> main 业务控制器
  -> 共享微信 adapter
  -> 微信窗口

contact_sync -> active_touch/contacts.json
DeepSeek Key -> main 进程 -> AI 文案/回复
业务结果 -> 对应业务目录，不回写共享 adapter

内容生产：素材原文件 -> content-engine 原地索引/探测 -> 线索视频混剪/产品效果视频/数字人工作流 -> 可编辑时间线/渲染 -> 成片中心；旧原声拆条与混剪只读历史与成片
产品详情图 -> 用户确认后登记到素材仓库 -> 后续内容工作流
```

内容分析、转码和渲染的资源队列必须与微信协调器隔离：内容任务可暂停、恢复或失败，不得占用微信 RPA 的锁，也不得阻断联系人同步、自动回复、主动触达或朋友圈计划。

## 本轮获客集成

- 独立归属标记保留已发布map-legacy-owner语义；未知付费结果与原始资料继续保留。验收边界见本轮收尾记录。

混剪页先恢复当前草稿，再分别读取素材、历史、声音和品牌；离页与任务归属校验拒绝迟到的旧结果。`narrated_batch.py` 提供历史摘要分页，详情在选中后读取；草稿写入及费用操作始终读最新状态。内容引擎metadata ready不启动渲染探测，`creative_domain.py` 在首次相关读取时探测并缓存能力快照；成片、部分任务/详情读取仍可能触发探测，实际制作前继续完整校验。废弃的原声拆条与混剪仅保留历史/成片访问，不再提供执行入口。
