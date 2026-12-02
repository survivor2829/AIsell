# 数字员工形象资源

三位数字员工各有 3 种可选外观，共 9 种。角色、外观名称、图片前缀、裁切位置、主题色、背景图案和装饰元素统一配置在 [role-appearance.json](../../src/shared/role-appearance.json)。切换外观时，人物图片与对应的界面背景、色彩及装饰元素一起切换；用户修改角色名字不改变外观资源的标识。

| 默认角色 | 外观 ID / 名称 | 人物图片 | 背景图案 |
| --- | --- | --- | --- |
| 小玺 | `original` / 经典小玺 | `xiaoxi-integrated-idle.png` | `agent-original.svg` |
| 小玺 | `welcome` / 热情相迎 | `xiaoxi-welcome-idle.png` | `agent-welcome.svg` |
| 小玺 | `connect` / 随时在线 | `xiaoxi-connect-idle.png` | `agent-connect.svg` |
| 小惠 | `original` / 经典小惠 | `xiaohui-integrated-idle.png` | `production-original.svg` |
| 小惠 | `studio` / 灵感手记 | `xiaohui-studio-idle.png` | `production-studio.svg` |
| 小惠 | `create` / 创作时刻 | `xiaohui-create-idle.png` | `production-create.svg` |
| 小联 | `original` / 经典小联 | `xiaolian-integrated-idle.png` | `operations-original.svg` |
| 小联 | `growth` / 增长伙伴 | `xiaolian-growth-idle.png` | `operations-growth.svg` |
| 小联 | `channels` / 连接更多 | `xiaolian-channels-idle.png` | `operations-channels.svg` |

`xiaoxi-idle.png`、`xiaohui-idle.png`、`xiaolian-idle.png` 保留为早期原稿，不计入以上 9 种可选外观；经典外观使用已有的 `*-integrated-idle.png` 融合版本。

## 用户提供的 6 张原图

新增 PNG 从用户 Downloads 目录中的以下文件原样复制，未重绘、抠图或改写图片内容。2026-09-08 已逐一核对来源文件与本目录副本的 SHA-256，两者一致。背景 SVG 为界面配套装饰资源，不替换原图内自带的背景元素。

| 本目录文件 | Downloads 来源文件 | SHA-256（来源与副本一致） |
| --- | --- | --- |
| `xiaoxi-connect-idle.png` | `ChatGPT Image 2026年9月7日 14_36_43.png` | `5671A5F0953091392C0DA4E914CBBB515540C1021FB3168F104C8C0B5F1E0E86` |
| `xiaoxi-welcome-idle.png` | `ChatGPT Image 2026年9月7日 14_36_39.png` | `BA3A79580640056DE4D6CA6B257DD5BB44E098B3F48677E7E5DDE805D107EA27` |
| `xiaohui-create-idle.png` | `ChatGPT Image 2026年9月7日 14_36_33.png` | `A5BCC38F1D1D6AD6152C7E0BB2E54B3FE667633E4A6E9A5A88821C1CF471FF57` |
| `xiaohui-studio-idle.png` | `ChatGPT Image 2026年9月7日 14_36_26.png` | `37AB3236F757DC9C0781D8A219672185A7C28EC64B1FBB7621FB58B03C0BDB09` |
| `xiaolian-growth-idle.png` | `ChatGPT Image 2026年9月7日 14_36_17.png` | `10829E2A00A64A96F905CCF4E68ABB97E491B7A72C7B4F1465134FCD127F3A7A` |
| `xiaolian-channels-idle.png` | `ChatGPT Image 2026年9月7日 14_36_22.png` | `8C704910D4AC98D7199D39B91989E91E1D249CF590C017854BB0A7738904EB02` |

## 当前动效方式

2026-09-08 底色融合修正：九套外观的 `surface` 已依据各自原图上方与两侧背景取样校准，角色首页使用同一底色，人物叠加由 `multiply` 改为 `darken`，避免浅色背景重复染深形成矩形色块。PNG 保持原样，当前实现属于底色融合，不是真透明抠图。Electron 已检查九套外观在 1800×950、1180×950 下的显示；截图及结果见 `outputs/experience-refinement-20260908/portrait-blend/`。透明图工具的试稿没有 alpha 通道，未接入应用。

当前只加载静态 `idle` 图片，配合 CSS 轻微呼吸等动效；没有眨眼或挥手动作帧。仅新增同前缀的 `-blink.png`、`-wave.png` 不会自动启用动作，后续需要动作帧时应同时调整加载与播放实现，并另行验收。

## 素材与教程伙伴

物保素材库复用 `materials-assistant.png`；操作教程使用新增 `tutorial-assistant-idle.png`（2026-10-12，由内置 imagegen 生成，以素材伙伴为画风参考的独立虚构人物）。原有人物图片与用户上传文件未修改。两位伙伴的名字、主题色和头像路径同样由角色配置管理，可更改称呼。

教程人物生成要求：约 35 岁中国女性、短棕发、浅蓝开衫、米色内搭，手持带播放标记的平板，温和指引；半身完整入画，浅蓝柔光背景，无文字或标识。采用静态图，无视频动作声明。

## 生意助手

`business-assistant.png` 为 2026-10-14 使用内置 imagegen 生成的独立虚构男性形象，默认名“小睿”。以 `materials-assistant.png` 为画风参考：约 30 岁中国男性、短发、暖燕麦色外套与米白内搭，手持平板，暖米白背景及琥珀色搜索、沟通、地球图标，无文字和品牌标识。原始生成图保留，现有角色素材未改动；这是静态形象，不含口播或动作帧。

小睿于同日按用户选择使用 imagegen 编辑为暖米白与琥珀主题，保留脸部身份和姿态；`business-original.svg` 将同主题元素延续到首页与三个子模块。

## 登录页抠图（`login/`）

登录页出镜员工用的透明背景图，2026-10-27 由上表原图派生：本地 IS-Net 抠图（`sidecars/product-detail/app/offline_cutout.py` 的 `remove_background()`），只保留人物这一块连通区域（去掉原图里漂浮的小图标），按人物边界裁切后缩到 1100×1400 以内，存为 WebP（质量 88）。没有重绘或改动人物内容。

| 文件 | 来源原图 | 员工 |
| --- | --- | --- |
| `login/production.webp` | `xiaoxi-integrated-idle.png` | 小影 |
| `login/agent.webp` | `xiaohui-integrated-idle.png` | 小微 |
| `login/operations.webp` | `xiaolian-integrated-idle.png` | 小绘 |
| `login/business.webp` | `business-assistant.png` | 小睿 |
| `login/materials.webp` | `materials-assistant.png` | 小禾 |
| `login/tutorials.webp` | `tutorial-assistant-idle.png` | 小丽 |

打招呼视频（`login/<员工>.webm`）：先由 `scripts/generate-login-presenter-loop.cjs` 经网关用 `wan3.0-video` 以对应抠图为首帧生成 5 秒 720P 片段（每位一条按人设写的提示词，结尾停在自然微笑），再用同一个本地 IS-Net 模型逐帧抠图、只保留主体；IS-Net 逐帧独立判断，会让动作中的手时有时无，所以再用局部背景差值（只取远离人物且是背景灰的像素估计背景）补回明显不是背景的部分，静止区域取相邻三帧中位数、人物惯常区域按惯常值保留；最后裁到人物外框，编码为带透明通道的 VP9 WebM。登录页只播一次，之后停在最后一帧静止（循环或定时的待机动作试过，显得刻意，已放弃）。

| 文件 | 生成（2026-10-26/27，wan3.0-video 720P 5 秒，每条约 ¥3） | 动作 |
| --- | --- | --- |
| `login/production.webm` | 任务 `b88bf150…` | 小影眨眼、点头、挥手 |
| `login/agent.webm` | 任务 `1e962870…` | 小微用笔点平板，抬头歪头眨眼，热情地笑 |
| `login/operations.webm` | 任务 `d4a1ac3f…` | 小绘扶眼镜，温柔浅笑点头 |
| `login/business.webm` | 任务 `b1cf36d1…` | 小睿看一眼平板数据，抬头自信微笑点头 |
| `login/materials.webm` | 任务 `a5b148a2…` | 小禾把平板转向镜头，歪头微笑眨眼 |
| `login/tutorials.webm` | 任务 `a08c2029…` | 小丽点平板上的播放键，看向镜头耐心微笑 |

另生成过 6 条待机片段（任务 `f8950840…` 等，约 ¥18）用于试验，最终未使用，不入包。

## 说话的视频与声音（2026-12-01）

用户：嘴在动就要有声音，声音要配得上人物形象（成熟、御姐音，不要萝莉音），也不要用软件里现成的配音。

- **声音**：每位员工一个按形象描述设计的专属声音（CosyVoice 声音设计，`voice-enrollment` / `cosyvoice-v3.5-plus`，免费），描述写明年龄、气质、女中音或男中音，不要童声、萝莉音；每人出几个候选，按音高（成熟女声约 180–215 Hz）和用户试听挑定。念的时候加语气指令（“成熟、低沉、有磁性的御姐语气”）。台词也影响音色：小微原台词“你好呀…！”把任何声音都念嫩了，改成平稳的“你好，我是小微。…”。设计时的试听音频最后一个字收得太急，正式配音改用同一声音逐句调用 `SpeechSynthesizer`，前后各留空白。
- **对口型视频**：`scripts/generate-presenter-voice-clip.cjs`，`wan2.6-i2v-flash` 以首帧图加这段声音（先传到阿里临时存储）生成，口型跟着声音走，约 ¥0.15/秒。抠图同 `.build/home-clips/matte.py`，声音以 Opus 留在同一个 WebM 里。

| 文件 | 内容 | 什么时候播 |
| --- | --- | --- |
| `login/<员工>.webm` | 有声自我介绍（如“你好，我是小影。素材交给我，视频我来做！”） | 登录页本次启动第一位出场、或客户点了谁；首页打开时的问候 |
| `home/<员工>-cheer.webm` | 有声“这周干得不错，继续加油！”并握拳轻挥 | 首页打开时，这周成绩比上周多的那位 |
| `home/<员工>-work.webm` | 无声，做自己那份工作（wan3.0-video 5 秒） | 首页鼠标指到她；登录页轮到的其他人 |

台词原文在 `src/renderer/presenter-sound.tsx`，界面上的字幕与说的话逐字一致。登录页和首页各自每次启动只自动开口一次；右上角有声音开关，记在本机。省电条件下（Windows 关动画等）不播。网关脚本注意：必须用本档案的 install-id（否则账号凭证会被判无效而清空），且一次只开一个网关会话（同一台电脑的会话会互相顶掉）。
