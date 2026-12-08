# 百度搭子 DuMate · magpie 供应商插件

把百度「DuMate 搭子」（千帆桌面端个人版）的聊天模型接进 magpie / OpenCode：
复用百度账号登录态，走官方网关 `dumate-svc.baidu.com`，积分额度、每日签到、模型目录一并接管。

- **包名**：`magpie-dumate`
- **provider id**：`dumate`（agent 里用 `dumate/<model>` 选模型）
- **许可**：MIT

## 功能

| 能力 | 说明 |
|---|---|
| **三种登录方式** | ① 浏览器登录/注册（自动抓 Cookie，隔离临时窗口，不碰日常浏览器数据）② 从 DuMate 桌面客户端只读导入（多账号逐 profile，AES-256-GCM 解密）③ 手动粘贴 Cookie |
| **登录态自愈** | 登录成功即把凭据副本写到 `~/.cache/magpie`（0600）；宿主重启/回写导致账号丢失后，`magpie-plugin dumate restore` 一键写回，不再重复登录 |
| **实时模型目录** | 登录后拉 live `GET /gateway/apis/v1/models`（实测 34 个），按白名单过滤内部路由/嵌入/画图模型；目录接口失败回退内置快照 |
| **聊天直通** | Cookie → 网关 Bearer token（服务端约 24h，提前 5 分钟刷新）→ `chat/completions`；流式原样直通，不读流、不缓冲 |
| **请求体适配** | 默认 `max_tokens` 钳 32768（调用方更小值保留）；流式自动补 `stream_options.include_usage`；纯工具 assistant 轮 `content:null`；远程 http(s) 图片本机下载转 data URI（≤10MiB、15s） |
| **请求体修形（0.3.1）** | 网关比 OpenAI 官方严，`tools[].function.parameters` 必须是 `{"type":"object","properties":{…}}`：缺 `type` 补上、`type` 是数组收敛成单类型、布尔 schema 换成空 object、`required` 剔除非字符串、`tool_calls[].function.arguments` 强制字符串、空 `tools:[]` 连 `tool_choice` 一起删。修完再发，避免 `tools.function.parameters.type must be "object"` 这类 400 |
| **账号级节流（0.3.3）** | 同一账号的请求**全进程串行**（闸门挂在 `globalThis`，网关对话与 GUI 模型测试共用一条队列，不会各排各的队）。基础间隔 **10 秒**（≈6 次/分，`MAGPIE_DUMATE_MIN_INTERVAL_MS` 可调，0 = 只串行不间隔）；一旦上游回 429，间隔跳到 **≥30 秒**并按 `retry-after`/指数退避（上限 5 分钟），连续 3 次成功后再逐级回落。等待期间响应 `AbortSignal`：客户端取消（如 GUI 测试 60s 超时）的请求**不会**再发上游。体验版限流额度极低（实测 2 分钟 25 次请求即触发 `user_rate_limit_exceeded`，冷却 2 小时以上） |
| **上游 WAF 403 重试（0.3.3）** | 上游偶发 0.6s 内弹 Cloudflare 式拦截（`site owner has blocked access`，实测 gpt-6-astra）：非登录失效的 403 等 3 秒自动重试一次；登录失效 403 仍原样上报不重试 |
| **积分额度** | 卡片显示套餐与积分余额（分池统计，只算搭子活跃包），带到期预警；额度数据用于智能路由排序 |
| **每日签到 + 抽奖** | 自动调用 `loginBonusInfo` / `loginBonus` 领取每日积分（积分数取服务端计数器增量）；签到后顺手抽掉当天免费抽奖次数（`auto_draw` 选项，默认开；中奖自动入账，实物/月卡提示需在 DuMate 客户端领取） |
| **成长计划任务** | 签到后自动过一遍官方任务板：零成本行为类任务直接上报；提问类任务（`QUERY_INPUT`）用模型代答后上报（成本约 1-2 积分/条，奖励高于成本，模型自动回退）；手机端/邀请类任务不碰。奖励（积分/抽奖次数）自动入账 |
| **设备指纹** | `X-Dumate-Device-Id` 按账号独立虚拟设备（反风控隔离）；可选「与本机同设备」模式 |
| **错误语义** | 登录失效 → 401 + `signIn: expired`；限流 429 可重试；上游 5xx → 503；模型级错误不杀账号 |
| **凭据安全** | 凭据由 magpie 账号槽保管；插件副本与设备 ID 只写 `~/.cache/magpie`（0600）；不写客户端目录，不存 token 明文副本 |

## 安装

```bash
magpie plugin add nircikt/magpie-dumate
magpie provider on dumate
```

## 登录（三种方式，任选其一）

1. **浏览器登录/注册（推荐）**：点登录后打开一个隔离的临时 Chromium 窗口，在里面登录百度账号（无账号可先注册，需手机验证码）。登录成功自动抓 Cookie 并导入；**窗口在导入成功后才关闭**，失败会保留窗口并在顶部写明原因。
2. **从 DuMate 桌面客户端导入**：只读 `%APPDATA%\qianfan-desktop-app\auth.json` + `.cookie-key`，多账号逐 profile 导入；不写客户端目录。
3. **手动粘贴 Cookie**：在浏览器登录 `console.bce.baidu.com` 后，从开发者工具复制完整 Cookie 请求头粘贴。

登录成功会先打 `GET /api/dumate/user/info` 校验；卡片显示名取昵称，uid 取 `bceAccountId`。

## 登录态丢了怎么办

magpie 宿主在**重启 / 插件重装 / 内存态回写**时可能把账号弄丢（实测：登录成功 5 秒后宿主重启，账号消失）。
本插件登录时已把凭据副本写到 `~/.cache/magpie/dumate-auth-<uid>.json`，恢复只需：

```bash
magpie-plugin dumate status    # 查看插件副本与宿主账号
magpie-plugin dumate restore   # 把副本写回 ~/.config/magpie/plugin-auth.json（自动备份原文件）
```

然后让宿主重读：

```bash
magpie plugin off nircikt/magpie-dumate
magpie plugin on  nircikt/magpie-dumate
magpie provider on dumate
```

> 直接改 `plugin-auth.json` 后，**在 magpie 未被重启前**它可能用内存态回写覆盖，所以恢复后务必执行上面的重载。
> 动手前建议先备份：`Copy-Item ~/.config/magpie/plugin-auth.json ~/.config/magpie/plugin-auth.json.bak`。

## 使用

在 agent 里选 `dumate/<模型名>` 即可，例如：

```text
dumate/deepseek-v41-flash
dumate/qwen4-max
```

推理模型（如 `deepseek-v41-flash`）会先输出推理内容，推理也计入 `max_tokens`，建议给 ≥512 的输出预算。

## 扣费与省积分（按 token 计费）

DuMate 网关按 **token（输入 + 输出）计积分**，不是按次。实测（2026-12-07，qwen4-max）：

| 请求 | 扣费 |
|---|---|
| 小请求（~14 token） | ≈ 0.37-0.6 积分 |
| 32,416 字符（≈ 1.6-2 万 token） | ≈ 99 积分 |
| 429 用户级限流 / 404 无效模型 | **0 积分**（失败不扣费） |

因此：

- **网关无会话记忆**（两轮独立请求，第二轮回空）：历史必须全量携带，不能像 ToDesk 那样「复用会话 + 截断历史」，截断即丢上下文。
- 能省的是**重复字节**：插件默认开启 `请求体无损去重` —— 只折叠逐字节相同的重复消息（相邻重复、重复 system、整段历史重复粘贴），删的是纯重复、不丢信息；请求体小于 1KB 直接跳过（快路径，不解析 JSON）。
- 输出 token 是扣费大头：`max_tokens` 已钳 32768（调用方更小值保留），推理模型给 ≥512 输出预算。

## 插件选项

| 开关 | 默认 | 作用 |
|---|---|---|
| 自动任务 | 开 | 签到后完成成长计划任务（零成本任务直接上报；提问类用便宜模型代答，成本约 1-2 积分、奖励更高）。 |
| 自动抽奖 | 开 | 每日签到后抽掉当天免费抽奖次数（中奖入账；实物/月卡提示需在客户端领取）。 |
| 与本机同设备 | 关 | 关：每账号独立虚拟设备指纹（推荐）；开：与本机官方客户端同设备。 |
| 显示全部模型 | 关 | 开：列出上游全部模型；关：只列主力聊天模型。 |
| 请求体无损去重 | 开 | 折叠逐字节相同的重复消息（相邻重复 / 重复 system / 整段重复粘贴），不丢信息；按 token 计费下省重复部分开销。 |

## 已知限制

- 上游对账号有用户级限流（`user_rate_limit_exceeded`，HTTP 429）：新账号或当日请求过多时，多数模型会暂时 429，等冷却即可；插件把 429 如实透传给宿主（可重试，不杀账号）。**实测量级（2026-12-08）**：体验版账号 2 分钟内 25 次请求即触发，冷却 >2 小时，而积分余额仍有 97.9%（失败不扣分，跟额度无关）。0.3.2 起插件自己按账号全进程串行 + 自适应间隔（基础 10s，429 后 ≥30s 退避），宿主侧建议同时 `magpie provider set dumate patience=off`——否则 magpie 的 `patience`（默认 1m）会在 429 后自动重试到 `tries=8`、单条烧 41–45 秒，等于限流期间继续打账号。
- **GUI「全选」测试超时的成因（0.3.2 已修）**：magpie 的模型测试超时是 **60 秒**，且测试并发发起。0.3.1 的固定 30s 间隔会让排队第 3 个以后必超（`no answer in 1m0s`），更糟的是网关对话与测试各持一份模块级队列 → 彼此并发 → 上游 429。0.3.2 改成全进程共享队列 + 取消即不发上游；0.3.3 把基础间隔定为 10s——实测 5s（≈11 次/分）仍会把账号打进 429，这个账号的安全速率约 ≤6 次/分。注意：**GUI「全选」一次测 11 个模型，在 60s/个的测试超时下必然部分超时**（限速与超时的数学冲突，任何客户端都绕不过），建议分批 ≤5 个测；单个模型测试不受影响。0.3.4 起上游首字节 45 秒超时：被限流挂住的请求会快速断开（504「上游 45 秒未响应」），不再把整条队列堵死 60–90 秒。
- **模型可用性（2026-12-08 实测定案）**：11 个暴露模型**全部实测 200**（`deepseek-v4-pro` / `deepseek-v41-flash` / `glm-53` / `gpt-6-1-sol` / `gpt-6-2-astra` / `gpt-6-astra` / `gpt-6-sol` / `kimi-k31` / `qwen3.8-max` / `qwen38-flash` / `qwen4-max`）。此前「`gpt-6-*` 体验版 502 未开通」的结论已过时——12-08 复测全部可用（gpt-6-sol 历史 502×5 也已恢复）。推荐主力：`kimi-k31`（2.9s）/ `deepseek-v4-pro`（3.4s）；`gpt-6-2-astra` 偶发 150s 极慢响应，慎作主力。目录里其余 23 个（`deepseek-v4-flash-0731`、`glm-54`、`minimax-m4`、`dm-auto-model/*` 等）未纳入暴露，要用先实测。
- **magpie 会自动裁剪暴露列表**：目录刷新时，曾失败过的模型可能被移出暴露列表（12-08 18:18 实测 `models` 11 → 7，gpt-6-* 四个被裁，且 provider 被顺手置 off）。被裁的模型**实际仍可调**（网关直通，实测 200）；恢复：`magpie provider models dumate +<model>` 逐个重新暴露 + `magpie provider on dumate`。
- 推理模型的 `max_tokens` 给小了会得到「空正文」：推理内容计入输出预算，建议 ≥512（上游行为，插件不静默抬高）。
- 设备 ID 依赖 `vendor/device_info.node`（官方客户端 N-API 模块，随包分发）；不可用时回退纯 JS HMAC 与虚拟设备。
- **网关无会话记忆**：每轮请求都要带全量历史，长会话的输入 token 会逐轮增长（按 token 计费，越聊越贵）。插件只能去重、不能截断历史；要控成本请在 agent 侧压缩上下文或定期新开会话。

## 开发自检

```bash
node --test   # 单元测试（cookie 序列化 / 凭据回退 / 登录收尾状态机 / 请求体修形 / 账号级节流）
node --check index.mjs
npm pack --dry-run   # vendor/device_info.node 必须在清单里
```

单独跑新增的两组（0.3.1）：

```bash
node --test tests/schema-fix.test.mjs tests/throttle.test.mjs   # 16 项：400 修形 9 + 节流 7
```

节流参数（模块加载时读取，改完要重载插件 `magpie plugin off/on github:nircikt/magpie-dumate`，不重装、不动账号）：

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `MAGPIE_DUMATE_MIN_INTERVAL_MS` | `10000` | 基础发起间隔；`0` = 只串行不间隔 |
| `MAGPIE_DUMATE_BACKOFF_BASE_MS` | `30000` | 遇 429 后的退避下限，之后每次 429 翻倍（上限 5 分钟） |
| `MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS` | `45000` | 上游**首字节**超时：DuMate 被限流时会把连接挂住 60–90 秒，超时即断、让串行队列继续前进（0 = 不限） |
| `MAGPIE_DUMATE_BODY_IDLE_MS` | `45000` | **正文空闲**超时（0.3.5）：DuMate 限流时先回 200 SSE 头、随后只发 `: keepalive` 心跳、正文永不吐出，连接挂死；超过此时长没有真实 `data:` 事件就注入报错并结束流，客户端立即拿到结果、队列继续（0 = 不限） |

## 安全

- 不随仓库分发任何真实凭证；UA/版本号是官方客户端公开指纹常量。
- 所有网络请求只发往百度官方域名（`console.bce.baidu.com` / `dumate-svc.baidu.com` / `www.dumate.cn`）。
