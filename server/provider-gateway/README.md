# 统一 AI 供应商网关

这是桌面端测试频道使用的独立、仅回环监听的供应商网关。公网 443 仍由
`ai-maintenance` 提供 TLS；维护服务只把 `/v1/provider-gateway/` 原样转发到
`127.0.0.1:8444`。

## 协议

- `GET /v1/provider-gateway/health`：不需要授权，返回服务存活状态、运行时版本标识和上游超时契约。
- `GET /v1/gateway-internal/apimart-route`：只在服务器本机可达（公网转发只放行上面的前缀）。
  网关每 5 分钟沿客户生图的同一出站路径（配置了专用节点就走节点）不带密钥请求一次 APIMart：
  2xx–4xx 应答或被拒绝的重定向算 `ok`，5xx 或连接失败为 `unreachable`（只记错误类型）。
  这个检查不计费，请求本身不会触发检查；`npm.cmd run issues:pull` 的日报开头会显示结果。
- `GET /v1/gateway-internal/usage-alerts`：同样只在服务器本机可达。列出当天用量远超平时（今天 ≥ 50 元且 ≥ 近 7 天日均 5 倍）、
  已扣到负数底线、或今天被按账号限流挡过的账号（只给账号编号和手机尾号）；`npm.cmd run issues:pull` 的日报开头会显示。
- 负数底线与按账号限流（2026-11-24）：余额 ≤ -50 元（`XIAOXI_GATEWAY_DEBT_FLOOR_CNY`）时连做到一半的任务也停止付费；
  每个账号每分钟最多发起 120 次新的付费请求（`XIAOXI_GATEWAY_ACCOUNT_PAID_PER_MINUTE`，重放已有请求不计），超出返回 429
  `account_rate_limited`，`X-Xiaoxi-Error-Origin: gateway_rate_limit`，客户端按原有限流退避。
- `POST /v1/provider-gateway/session`：提交当前软件的已签名授权码和安装元数据，
  返回短期会话令牌及能力布尔值。授权码只在内存中校验，不写日志或数据库；
  为跨重启读取回执，仅保存会话令牌摘要、过期时间和授权主体，不保存令牌原文。
- `GET /v1/provider-gateway/capabilities`：需要会话令牌，只返回能力布尔值。
- 需要会话令牌的固定供应商路由：
  - DeepSeek：`/deepseek/chat/completions`、`/deepseek/v1/chat/completions`
  - 百炼：`/bailian/*`
  - 火山方舟：`/volcengine/ark/chat/completions`、`/volcengine/ark/images/generations`
  - 火山语音识别：`/volcengine/asr/recognize/flash`
  - 火山语音合成：`/volcengine/tts/sse`
  - APIMart：`/apimart/uploads/images`、`/apimart/images/generations`、
    `/apimart/tasks/<task-id>`、`/apimart/videos/generations`、
    `/apimart/seedance2/private-avatar/assets`（人物素材登记与列表，按授权主体隔离）

`apimart_video` 与 `apimart_avatar_assets` 能力表示路由及服务端凭据已配置，不代表上游网络、模型权限、人物审核或真实生成已验收。视频入口只接受 POST；人物素材入口只接受 GET/POST，GET 仅允许当前授权主体下的 `group=dh_<任务 UUID>` 定向查询，POST 拒绝查询参数及不符合约定的登记数据。

网关只接受上述固定路径，绝不把客户端提供的 URL 当作上游地址。客户端的
`Authorization`、`X-Api-Key` 等凭据不会转发；服务端从
`/etc/ai-maintenance/provider-gateway.env` 注入供应商凭据。
百炼工作区密钥须同时配置其配套的 `XIAOXI_GATEWAY_BAILIAN_ORIGIN`；支持通用
`https://dashscope.aliyuncs.com` 与阿里提供的 `https://<业务空间>.maas.aliyuncs.com`
官方地址；工作区密钥不应使用通用地址。禁止 HTTP、非443端口、用户信息及附加路径；
不要把密钥或业务空间地址写入安装包。请求体、授权码和
供应商响应不写入服务日志，响应大小和并发均有上限。带 operation ID 的
POST 响应会短期保存在仅网关服务账号可读的本地回执库中，用于断线恢复；
响应正文最多保留 24 小时，之后只保留防重复提交的标记至第 90 天。

所有上游供应商共用 `XIAOXI_GATEWAY_UPSTREAM_TIMEOUT_SECONDS`，默认 180 秒，
允许配置 30～180 秒；维护转发等待 240 秒，桌面供应商请求等待 270 秒，避免客户端先放弃仍在处理的请求。
health 默认返回运行文件的摘要标识，也可通过 `XIAOXI_GATEWAY_RUNTIME_REVISION` 指定发布标识；
标识和超时元数据用于诊断，不能替代能力声明或导致兼容客户端关闭全部 AI 功能。

### APIMart 专用出站

可在上述受保护的服务端环境文件中配置 `XIAOXI_GATEWAY_APIMART_PROXY_URL`，
让 APIMart 固定路由通过受控 HTTP CONNECT 代理出站。未配置时沿用原出站路径；
配置后不会被系统 `NO_PROXY` 绕过，不影响 DeepSeek、火山或其他供应商。
目标始终是官方 `https://api.apimart.ai`，证书和主机名校验保持开启；专用出站
禁止所有重定向，连接失败也不换路重发，原 operation 回执及未知结果停止规则保留。

当前标准库实现只接受 `http://` 代理地址（可含代理认证，凭据同样只存受保护配置），
APIMart 请求内容仍在 CONNECT 内通过 TLS 加密。`https://` 代理需要额外的代理层 TLS，
当前实现明确拒绝，避免静默降级；无效配置只报 `apimart_proxy_config_invalid`，不回显地址。
不要将工作站临时 SSH 转发或诊断 IP 配置为长期服务依赖。部署此代码不会自动启用代理，
需先确认长期可用的受控出站，再通过免费只读请求验收；不得以付费重试测试网络。

当前服务器于2026-10-09按用户授权部署独立`apimart-egress`服务：只监听回环47892，
仅放行APImart的TCP443，节点配置不随客户端分发。开机启动已启用，服务重启、
免费上传、真实单张生成及结果无代理下载已验证；详见
[验收与回滚记录](../../docs/handoff/2026-10-08-installed-closeout.md)。节点及订阅仍需
服务器侧维护，不把本次成功当作永久可用保证，也不替代安装版完整功能验收。

相同 operation ID 只在同一认证主体、目标、请求正文及相关请求头都一致时
共用持久回执；`GET /v1/provider-gateway/operations/<operation-id>` 可在断线后
查询原结果（处理中返回 202）。没有回执或回执状态不明时仍禁止自动重提；
网关升级前发生的请求无法追溯。已确认的 429 限流不保留回执，允许原有的有界重试。

火山方舟和火山语音的鉴权凭据不能按名称混用。`XIAOXI_GATEWAY_VOLCENGINE_API_KEY`
仅作为 Ark 的默认 Key；TTS 必须配置 `XIAOXI_GATEWAY_VOLCENGINE_TTS_API_KEY`，不借用 Ark Key。ASR 必须使用
`XIAOXI_GATEWAY_VOLCENGINE_ASR_API_KEY`（新版控制台）或同时配置
`XIAOXI_GATEWAY_VOLCENGINE_ASR_APP_ID` 与 `XIAOXI_GATEWAY_VOLCENGINE_ASR_ACCESS_TOKEN`
（旧版控制台）。ASR 资源 `volc.bigasr.auc_turbo` 也必须在火山语音控制台开通。

## 客户算力（billing.py）

- 每次转发后按供应商返回的用量（token、字数、音频时长、视频秒数、生图张数或 APIMart 回报的 cost）和服务器价格表算成本，扣 `成本 × XIAOXI_GATEWAY_BILLING_MARKUP（默认 1.3）× 40,000` 算力。价格表可用 `XIAOXI_GATEWAY_BILLING_PRICES_JSON` 按型号前缀覆盖，开户赠送量用 `XIAOXI_GATEWAY_BILLING_GRANT_POINTS`（默认 2000 万）。估价不是供应商账单，上线后按月对账校准。
- 带 `X-Xiaoxi-Billing-Job` 的请求先挂在该视频下；客户端 `POST /billing/settle {jobId, outcome}` 回报 `succeeded` 才扣，`failed` 不扣；24 小时无动静先按不扣处理（状态 `expired`，不再占用额度），之后补报 `succeeded` 仍会扣（电脑关机或断网）。443 转发只对带 `X-Xiaoxi-Billing-Protocol: 2`（会持久补报）的客户端转发任务编号，旧客户端照旧当场扣。回报带 `durable:true` 时，编号不属于当前账号返回 `known:false`，不建记录。异步视频/生图在提交时登记型号，完成查询时只计一次。
- 余额 ≤0 时，新的付费 POST 返回 `402 credit_exhausted`；已开着的视频编号、已有回执的重放不受影响。后台“不拦截”的账号照常记账但不拦截。充值先抵负数。
- 客户端 `GET /billing/balance` 读余额；后台经 `/v1/accounts-admin/accounts/<id>/{recharge,billing-access,billing}` 充值、切换拦截、看明细。

## 初次部署和更新

### 数字人口播套餐写稿额度（默认关闭）

`XIAOXI_GATEWAY_NARRATION_SCRIPT_QUOTAS_JSON` 只在服务器配置，按已验证的 license ID 分配
一个当前额度周期。例如 `{"license-example":{"periodId":"2026-10","startsAt":"2026-10-01T00:00:00Z","endsAt":"2026-11-01T00:00:00Z","limit":20}}`。
未配置、周期未开始或已结束、额度耗尽都拒绝生成，没有客户端额度覆盖和付费兜底。
更新额度或续期由运营明确配置；同一周期 ID 下调额度不清空已使用量，周期 ID 不应重复使用。

两个固定路由均要求现有 Bearer 会话：

- `GET /v1/provider-gateway/narration/script-quota` 返回 `{ok,quota:{status,periodId,startsAt,endsAt,limit,used,remaining}}`。
  `status` 为 `available / exhausted / disabled / inactive / unavailable`；未配置时没有时间字段。
- `POST /v1/provider-gateway/narration/script` 必须带 `X-Xiaoxi-Operation-Id`。
  JSON 输入为 `{topic,productFacts,reference?:{platform,title,body,url}}`，只接受这些有界资料字段；
  模型、提示词、受众和输出格式由服务端固定。返回 `{ok,operationId,title,script,emphasisPhrases,quota}`。
  文案长度仅作目标估计，用户确认后再配音，以实际音频时长为准。
- 原操作通过现有 `GET /v1/provider-gateway/operations/{operationId}` 查询。
  同一 ID、相同输入复用原回执；不同输入返回 `operation_payload_mismatch`。
  202 只表示原请求仍在执行，必须 GET 查询，不能创建新操作 ID 自动重试。

额度预占和回执建立在同一个 SQLite 事务中，多线程／多进程也不能超额。
成功和供应商已返回但格式不合格的响应消耗一次额度；明确的 4xx 拒绝或确定未发送的请求释放额度，
但同一操作仍缓存失败结果，不自动重发。超时、5xx 或进程退出导致的不确定结果保留预占，
只允许查询；不能因客户重新打开页面而再次调用。运维确认未产生费用后才能处理未知预占。
回执沿用现有保留期；轻量额度账与操作 ID 墓碑不会随回执清理删除，防止旧操作重新购买。
`quota` 在成功回执里是当时的快照，当前余额应重新 GET 查询。继续使用持久 receipt DB 和稳定 session secret。

配置和服务器部署需另获授权；本地测试使用替身供应商，不代表云端接口已上线或额度已开通。

客户端通过已认证的 `/v1/provider-gateway/capabilities?price_model=gpt-image-2.5-ext`
核实公开单价，历史任务可查询 `gpt-image-2`。网关匿名读取固定 APImart 价格地址，
不转发会话或供应商凭据；成功缓存120秒、失败冷却5秒，普通能力查询不依赖核价。
专用出口仅额外允许 `apimart.ai:443` 价格站，客户不直连境外核价站。
报价失败保留任务并停止付费提交，不使用陈旧价格自动兜底。

在服务器上以 root 执行本目录的 `install.sh`。已存在的维护服务用其自身的
`server/maintenance/upgrade.sh` 更新 443 转发代码；网关代码用本目录的
`upgrade.sh` 更新。两个脚本都会保留旧代码并在启动失败时恢复，环境文件不会被
覆盖。

初次安装会生成 root 拥有、`ai-gateway` 组可读的环境文件。供应商 key 只能在
服务器上通过受控运维方式写入该文件，不能放入源码、安装包、日志或聊天消息。
