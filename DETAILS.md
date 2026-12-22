# 百度搭子 DuMate · magpie 供应商插件

把百度「DuMate 搭子」（千帆桌面端个人版）的聊天模型接进 magpie / OpenCode：复用百度账号登录态，走官方网关 `dumate-svc.baidu.com`，积分额度、每日签到、模型目录一并接管。

- **版本**：0.3.33
- **包名**：`magpie-dumate`
- **显示名**：`百度搭子 DuMate`（`package.json` 的 `magpie.name`，与 `src/context.mjs` 的 `PROVIDER_NAME` 一致）
- **provider id**：`dumate`（agent 里用 `dumate/<model>` 选模型）
- **许可**：MIT
- **仓库**：<https://github.com/nircikt/magpie-dumate>

## 0.3.33 全量修复摘要

本版针对 2026-12-20 全量审计（P0×8、P1×12、P2×17、P3×8）做整包收口，并补齐 0.3.32 三项定向能力：真机端到端回归、模型版本协商缓存、发布门落地；0.3.33 修复 Linux CI 上 Windows 专属用例未跳过导致的 12 个误报。源码修复、回归测试、文档真值同步与发布门一起落地。

| 级别 | 修复内容 |
|---|---|
| **P0** | ASCII 工具名改为可逆编码（`a.b` 与 `a_b`、`get.weather` 与 `get_weather` 不再碰撞），`tool_choice` 按原始名映射判定存活，不再强制调用被保留的另一个工具；200 JSON 错误信封覆盖 string / array / 任意非空对象 / 顶层 `code`+`message`，按精确码表映射 429 / 401 / 400 / 404 并保留 `Retry-After`；远程图片默认拒绝，只有显式开启 `allow_remote_images`（或 `MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES=1`）后才允许下载，且仅 `https`、DNS 解析后拒绝 loopback / 私网 / link-local / 保留段、`redirect:"manual"` 逐跳校验，并限制每请求数量、并发、单图与总字节预算及超时；CLI 凭据备份以 `0600` 落盘（POSIX），`restore` 仅在唯一备份时可无歧义恢复，多份备份只列候选、写回必须显式 `--uid` 或 `--all`，写前校验备份新鲜度并加跨进程文件锁；新号福利改 `pending/attempts/lastError/final` 状态机，5xx / 网络抖动不再永久锁死；抽奖剩余次数未知（`null`/缺字段）不再当成 0，按有界尝试或 failed 交宿主重试；任意 2xx 响应的 `Set-Cookie` 轮换统一吸收并持久化；302 重试前立即用新 cookie 刷新 csrf。 |
| **P1** | loader 捕获 `getAuth()` 抛错并回干净的 401 / 503；桌面续期先校验会话 cookie 并轻量实测 `user/info`，不再无条件续期；登录收尾的 `metadata.cookies` 改用轮换后的值；旧 uid 为空时补齐新身份；自持备份写入失败显式告警；设备 ID 首次生成原子创建，跨进程不再各生成一份；任务 / 新号状态读改写加跨进程文件锁；任务超时真正 abort 底层请求；SSE `[DONE]` 跨 chunk 缓冲识别；签到遇 429 立即收口，不再继续任务 / 抽奖；签到失败文案保留任务失败原因；所有早退 / 抛错路径统一取消响应体；console / models / draw / tasks 统一独立 deadline，宿主吞 `AbortSignal` 时也能超时收口。 |
| **P2** | 429 文案区分「触发限流，请稍后」与「余额不足」；JSON 错误体有界读取且可取消；content-type 与正文形状不符时按正文形状二次判定；SSE 看门狗只认真实负载，`event:` / `id:` / `data: {}` 心跳不再骗过超时；只接受 POST + 字符串 body，其余明确 400；`x-dumate-session-id` 按 UTF-8 安全截断；token 缓存清理过期项，token 端点 429 原样透传；模型目录 limit 缺失时兜底、`toolcall` 按实测 / 白名单判定；静态表可疑 limit 保守化；客户端版本支持协商与 `MAGPIE_DUMATE_CLIENT_VERSION` 覆盖；`was.models` 形状校验；Linux 浏览器候选路径修正；浏览器登录 CDP 端口加固；清理死代码 `selectCookies`；`claimedToday` 严格布尔归一；204 / 空 2xx 视为成功；抽奖 POST 正文有界读取。 |
| **P3** | `package.json` version 对齐 `0.3.33` 并补 `repository` / `bugs` / `homepage`；本文件与 README 以当前源码为 truth 重写；从 git 索引与工作树删除已提交的 `fakebin/`、`pf86/` 测试夹具并加入 `.gitignore`；新增 Node 22 CI（`.github/workflows/plugin-check.yml`）、静态自检 `scripts/check.mjs`、发布七项门 `scripts/verify-release.mjs`（兼容 gh 2.105 release view 字段）；凭据权限声明与实现对齐（不再笼统宣称 0600）；vendor 原生模块与纯 JS HMAC 兜底说明；补齐 package 元信息。 |

**验证**：全量测试 `558 / 558` 通过、`0` 失败（`node --test --test-reporter=tap "tests/**/*.test.mjs"`，约 18s；Linux CI 跳过 12 个 Windows 专属用例）；`node scripts/check.mjs` 退出码 0。真机 E2E：`node scripts/e2e-live.mjs --live` 全阶段 PASS（模型目录 live、真实 SSE 聊天、积分额度、签到/任务板/抽奖、版本协商）。发布门：`node scripts/verify-release.mjs . v0.3.33 github:nircikt/magpie-dumate#<sha>` 七项全过。

### 0.3.32 定向补齐

| 方向 | 落地 |
|---|---|
| **真机端到端回归** | 新增 `scripts/e2e-live.mjs`（显式 `--live` 才运行，默认读宿主 `plugin-auth.json`，不打印 Cookie/token）：模型目录 → 真实 SSE 聊天 → 积分额度 → 签到/任务板/抽奖 → `/client-version`。2026-12-23 实测 PASS：8 个 live 模型、聊天返回 `E2E_OK`、额度 3062.22、签到+任务×2+抽奖×2、版本协商 `1.0.100`。真机回归发现并修复两处上游漂移：任务硬编码 `deepseek-v41-flash` 被收回权限导致 403 `model_access_denied`（改为按 live 目录选可访问模型）；推理模型在 64 token 预算下只输出 reasoning 导致空内容（E2E 预算提高到 256，任务超时 12s→20s）。 |
| **模型版本协商缓存** | `/client-version` 结果增加短 TTL 缓存：内存 + `~/.cache/magpie/dumate-client-version.json` 磁盘缓存（默认 30 分钟）、并发 in-flight 去重、网络失败回退陈旧缓存、不同 URL 集合隔离；`MAGPIE_DUMATE_CLIENT_VERSION_TTL_MS=0` 可关闭，缓存文件可用 `MAGPIE_DUMATE_CLIENT_VERSION_CACHE_FILE` 覆盖。插件启动在宿主注入 fetch 时自动协商一次，后续启动直接命中缓存。 |
| **发布门落地** | 提交 `v0.3.33`、推送 `main` 与 tag、创建非 draft GitHub Release、`magpie plugin add github:nircikt/magpie-dumate#<full-sha>` 装机，并跑完整七项门（工作树干净 / HEAD↔tag / package 版本 / Release / 远端 tag / magpie 注册与 provider / 装机版本）。 |

## 功能

| 能力 | 说明 |
|---|---|
| **三种登录方式** | ① 浏览器登录/注册（自动抓 Cookie，隔离临时窗口，不碰日常浏览器数据）② 从 DuMate 桌面客户端只读导入（多账号逐 profile，AES-256-GCM 解密）③ 手动粘贴 Cookie |
| **登录态自愈** | 登录成功即把凭据副本写到 `~/.cache/magpie`（POSIX 下以 0600 创建并校验权限位；Windows 下 Node 的 mode 不生效，依赖用户目录 ACL，不宣称 0600）。宿主重启/回写导致账号丢失后，`magpie-plugin dumate restore` 写回。桌面源重读客户端；浏览器/手动粘贴源在到期前用现有 Cookie 实测 `user/info`，有效就顺延 7 天，真失效才报 `signIn:expired`。`restore` 仅在唯一备份时可无歧义恢复；多份备份默认只列候选，写回需显式 `--uid <uid>` 或 `--all`，写前校验备份新鲜度、先备份宿主文件并加跨进程文件锁 |
| **实时模型目录** | 登录后拉 live `GET /gateway/apis/v1/models`；默认只列 **14 个主力聊天模型**（`deepseek-v41-flash`、`deepseek-v4-pro`、`kimi-k31`、`kimi-k3`、`qwen4-max`、`qwen3.8-max`、`qwen38-flash`、`glm-53`、`glm-53-flash`、`glm-5`、`doubao-seed-2-0-pro`、`qwen3.5-397b-a17b`、`qwen3.5-35b-a3b`、`ernie-4.5-turbo-vl-32k`），打开「显示全部模型」列出上游全部可用模型（实测约 35 个），仍过滤内部路由/嵌入/画图模型；目录接口失败回退内置静态快照（与主力表同源）。上游没有任何 GPT 系列，目录不列任何 `gpt-*` |
| **聊天直通** | Cookie → 网关 Bearer token（服务端约 24h，提前 5 分钟刷新）→ `chat/completions`；流式原样直通，不读流、不缓冲 |
| **请求体适配** | 默认 `max_tokens` 钳 32768（调用方更小值保留）；流式自动补 `stream_options.include_usage`；纯工具 assistant 轮 `content:null`；**远程图片默认拒绝**：仅当插件选项 `allow_remote_images` 开启（或环境变量 `MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES=1`，仅测试/高级用户）时，才把消息里的 `https` 图片下载转 data URI——DNS 解析后拒绝 loopback / 私网 / link-local / 保留段，`redirect:"manual"` 逐跳校验，每请求最多 `MAGPIE_DUMATE_IMAGE_MAX_COUNT` 张（默认 8）、并发有上限、单图 ≤ `MAGPIE_DUMATE_IMAGE_MAX_BYTES`（默认 10 MiB）、总字节预算为单图上限 2 倍、超时 `MAGPIE_DUMATE_IMAGE_TIMEOUT_MS`（默认 15s） |
| **请求体修形** | 网关比 OpenAI 官方严，`tools[].function.parameters` 必须是 `{"type":"object","properties":{…}}`：缺 `type` 补上、`type` 是数组收敛成单类型、布尔 schema 换成空 object、`required` 剔除非字符串与未声明属性、`tool_calls[].function.arguments` 强制字符串、空 `tools:[]` 连 `tool_choice` 一起删。工具名非法字符（含 ASCII 标点、中文、emoji）可逆编码，重名丢弃后同步删除 `tool_choice` 对该原始名的映射，避免强制调用错工具。修完再发，避免 `tools.function.parameters.type must be "object"` 这类 400 |
| **账号级节流** | 同一账号的请求**跨进程串行**：进程内挂 `globalThis`，进程间用 `%TEMP%\magpie-dumate-gates` 共享 `lastStart/interval` 并原子抢锁；网关对话、GUI 模型测试、后台任务不会各排各的队。基础间隔 **10 秒**（≈6 次/分，`MAGPIE_DUMATE_MIN_INTERVAL_MS` 可调，0 = 只串行不间隔）；一旦上游回 429，间隔跳到 **≥30 秒**并按 `retry-after`/指数退避（上限 5 分钟），连续 3 次成功后再逐级回落，退避状态同步给其它进程。等待期间响应 `AbortSignal`：客户端取消的请求不会再发上游。体验版限流额度极低（实测 2 分钟 25 次请求即触发 `user_rate_limit_exceeded`，冷却 2 小时以上） |
| **上游 WAF 403 重试** | 上游偶发 0.6s 内弹 Cloudflare 式拦截（`site owner has blocked access`）：非登录失效的 403 等 3 秒自动重试一次（等待可被取消打断，映射 499）；登录失效 403 仍原样上报不重试 |
| **积分额度** | 卡片显示套餐与积分余额（优先上游总账，分池统计只算搭子活跃包），带到期预警；额度数据用于智能路由排序；429 与余额不足文案分开 |
| **每日签到 + 抽奖** | 自动调用 `loginBonusInfo` / `loginBonus` 领取每日积分（积分数取服务端计数器增量）；签到后顺手抽掉当天免费抽奖次数（`auto_draw` 选项，默认开；中奖自动入账，实物/月卡提示需在 DuMate 客户端领取）；剩余次数未知时不再静默当 0；遇到 429 立即停止后续奖励步骤 |
| **成长计划任务** | 签到后自动过一遍官方任务板：零成本行为类任务直接上报；提问类任务（`QUERY_INPUT`）只用免费档 `deepseek-v41-flash` 单模型代答后上报，**不做模型回退**（429/5xx 不再换模型重发）；每日提问预算按**发出数**预扣（上限 10 条），落盘失败即停手；手机端/邀请类任务不碰。奖励（积分/抽奖次数）自动入账 |
| **设备指纹** | `X-Dumate-Device-Id` 按账号独立虚拟设备（反风控隔离，首次生成原子创建）；可选「与本机同设备」模式 |
| **错误语义** | 登录失效 → 401 + `signIn: expired`；429 按上游码区分「触发限流，请稍后」与「余额不足」并透传 `Retry-After`，宿主 fail-fast；200 JSON 错误信封（含 `error` 为 string/array/object 或顶层 `code`/`message`）同样归一，不再当成功透传；上游 5xx → 503；token 端点 429 保持 429；模型级错误不杀账号；`getAuth()` 读取异常回 401/503 而不是让 loader 抛错 |
| **凭据安全** | 凭据由 magpie 账号槽保管；插件副本与设备 ID 只写 `~/.cache/magpie`；CLI 备份写 `~/.cache/magpie/_backups`（POSIX 0600）。POSIX 上创建后校验权限位，异常时告警；Windows 上依赖用户目录 ACL，不宣称 0600。不写客户端目录，不存 token 明文副本 |

## 安装

```powershell
magpie plugin add github:nircikt/magpie-dumate
magpie provider on dumate
```

需要 Node `^22.19.0 || >=24.0.0`（`package.json` 的 `engines`）。发布物不含测试夹具；`fakebin/`、`pf86/`、`empty/`、`home/`、`dumate-login-*` 已在 `.gitignore` 中忽略。

## 登录（三种方式，任选其一）

1. **浏览器登录/注册（推荐）**：点登录后打开一个隔离的临时 Chromium 窗口，在里面登录百度账号（无账号可先注册，需手机验证码）。登录成功自动抓 Cookie 并导入；**窗口在导入成功后才关闭**，失败会保留窗口并在顶部写明原因；关窗会立即中止登录等待。
2. **从 DuMate 桌面客户端导入**：只读 `%APPDATA%\qianfan-desktop-app\auth.json` + `.cookie-key`，多账号逐 profile 导入；不写客户端目录。
3. **手动粘贴 Cookie**：在浏览器登录 `console.bce.baidu.com` 后，从开发者工具复制完整 Cookie 请求头粘贴。

登录成功会先打 `GET /api/dumate/user/info` 校验；卡片显示名取昵称，uid 取 `bceAccountId`。任何 2xx 响应里的 `Set-Cookie` 轮换都会吸收并写回凭据与自持备份。

## 登录态丢了怎么办

magpie 宿主在**重启 / 插件重装 / 内存态回写**时可能把账号弄丢（实测：登录成功 5 秒后宿主重启，账号消失）。
本插件登录时已把凭据副本写到 `~/.cache/magpie/dumate-auth-<uid>.json`（空 uid 账号按 Cookie 指纹区分）。先看状态与候选：

```bash
magpie-plugin dumate status              # 查看插件副本与宿主账号
magpie-plugin dumate restore             # 唯一备份时恢复该账号；多份备份时只列出候选，不写回
magpie-plugin dumate restore --uid <uid> # 写回指定账号（会先备份宿主文件并校验新鲜度）
magpie-plugin dumate restore --all       # 显式写回全部候选
```

> `magpie-plugin` 这个 shim 由 bun 装在 `~/.config/magpie/plugins/node_modules/.bin/`，**不在普通终端 PATH**。
> 若提示找不到命令，用全路径或直接用 node 跑 CLI：
> `node ~/.config/magpie/plugins/node_modules/magpie-dumate/scripts/cli.mjs status`（`restore`/`import` 同理）。
> 失败时退出码非 0（无副本/写失败=1，未知命令=2），便于脚本判断。过期或已失效的备份不会静默写回覆盖宿主当前账号。

然后让宿主重读：

```bash
magpie plugin off github:nircikt/magpie-dumate
magpie plugin on  github:nircikt/magpie-dumate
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

- **网关无会话记忆**（两轮独立请求，第二轮回空）：历史必须全量携带，不能「复用会话 + 截断历史」，截断即丢上下文。
- 能省的是**重复字节**：插件默认开启 `请求体无损去重` —— 只折叠逐字节相同的重复消息（相邻重复、重复 system、整段历史重复粘贴），删的是纯重复、不丢信息；请求体小于 1KB 直接跳过（快路径，不解析 JSON）。**工具结果带不同 `tool_call_id`、assistant 带不同 `tool_calls` 时永不折叠**。
- 输出 token 是扣费大头：`max_tokens` 已钳 32768（调用方更小值保留），推理模型给 ≥512 输出预算。

## 插件选项

| 开关 | 键 | 默认 | 作用 |
|---|---|---|---|
| 自动任务 | `auto_tasks` | 开 | 签到后完成成长计划任务（零成本任务直接上报；提问类只用 `deepseek-v41-flash` 单模型代答，成本约 1-2 积分、奖励更高，不做模型回退）。 |
| 自动抽奖 | `auto_draw` | 开 | 每日签到后抽掉当天免费抽奖次数（中奖入账；实物/月卡提示需在客户端领取）。 |
| 与本机同设备 | `device_mode` | 关 | 关：每账号独立虚拟设备指纹（推荐）；开：与本机官方客户端同设备。 |
| 显示全部模型 | `show_all_models` | 关 | 开：列出上游全部可用模型；关：只列 14 个主力聊天模型。注意宿主已缓存的旧模型不会因插件过滤自动删除，需 `magpie provider models dumate -<model>` 逐个移除。 |
| 请求体无损去重 | `body_dedupe` | 开 | 折叠逐字节相同的重复消息（相邻重复 / 重复 system / 整段重复粘贴），不丢信息；按 token 计费下省重复部分开销。 |
| 允许远程图片 | `allow_remote_images` | 关 | 关：拒绝消息里的所有远程 `http(s)` 图片 URL（不发起任何本机请求，原样拒绝或跳过该图片）；开：仅允许 `https`，经 DNS/私网/逐跳重定向校验后下载转 data URI，受数量/并发/字节/超时预算约束。环境变量 `MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES=1` 可覆盖为开启（仅测试/高级用户）。 |

## 已知限制

- 上游对账号有用户级限流（`user_rate_limit_exceeded`，HTTP 429）：新账号或当日请求过多时，多数模型会暂时 429，等冷却即可；插件把 429 如实透传给宿主（可重试，不杀账号）。**实测量级（2026-12-08）**：体验版账号 2 分钟内 25 次请求即触发，冷却 >2 小时，而积分余额仍有 97.9%（失败不扣分，跟额度无关）。插件自己按账号跨进程串行 + 自适应间隔（基础 10 秒，429 后 ≥30 秒退避），宿主侧建议同时 `magpie provider set dumate patience=off`——否则 magpie 的 `patience`（默认 1m）会在 429 后自动重试到 `tries=8`、单条烧 41–45 秒，等于限流期间继续打账号。
- **GUI「全选」测试超时的成因（已修）**：magpie 的模型测试超时是 **60 秒**，且测试并发发起。早期固定 30s 间隔会让排队第 3 个以后必超（`no answer in 1m0s`），更糟的是网关对话与测试各持一份模块级队列 → 彼此并发 → 上游 429。现在全进程共享队列 + 跨进程闸门 + 取消即不发上游；基础间隔定为 **10 秒**——实测 5s（≈11 次/分）仍会把账号打进 429，这个账号的安全速率约 ≤6 次/分。注意：**GUI「全选」一次测 14 个模型，在 60s/个的测试超时下必然部分超时**（限速与超时的数学冲突，任何客户端都绕不过），建议分批 ≤5 个测；单个模型测试不受影响。上游首字节 45 秒超时：被限流挂住的请求会快速断开（504「上游 45 秒未响应」），不再把整条队列堵死 60–90 秒。
- **模型可用性**：默认暴露的 **14 个主力聊天模型**（见上）经实测可用。上游 `/models` 列出的其余模型中，`BG-6-S` / `BG-6.1-S` / `BG-6.2-A` / `BG-6.2-S`、`minimax-m4`、`glm-54`、`ernie-v55-flash-preview`、`doubao-seed-2-1-lite` 经 OpenAI 兼容聊天路径一律被网关回 `400 required headers invalid`（官方客户端走专有协议，第三方接不了），已从默认主力目录与静态兜底剔除；**上游不提供任何 GPT 系列**（`gpt-4o` 实测 `404 invalid_model「api not registered」`），目录不再列 `gpt-*`。目录里其余模型未纳入默认暴露，要用先实测。
- **magpie 会自动裁剪暴露列表**：目录刷新时，曾失败过的模型可能被移出暴露列表；被裁的模型**实际仍可调**（网关直通），恢复：`magpie provider models dumate +<model>` 逐个重新暴露 + `magpie provider on dumate`。
- 推理模型的 `max_tokens` 给小了会得到「空正文」：推理内容计入输出预算，建议 ≥512（上游行为，插件不静默抬高）。
- 设备 ID 优先使用 `vendor/device_info.node`（官方客户端 N-API 模块，随包分发，Windows PE）；不可用时回退纯 JS HMAC 与虚拟设备。
- **远程图片默认不可用**：为防 SSRF 与本机数据外发，插件默认拒绝消息里的远程图片 URL；确需使用时显式开启 `allow_remote_images`，且只支持 `https` 公网地址（内网/回环/链路本地/保留地址与重定向到这些地址的请求一律拒绝）。
- **网关无会话记忆**：每轮请求都要带全量历史，长会话的输入 token 会逐轮增长（按 token 计费，越聊越贵）。插件只能去重、不能截断历史；要控成本请在 agent 侧压缩上下文或定期新开会话。

## 开发自检与发布门

```bash
node --test --test-reporter=tap "tests/**/*.test.mjs"   # 全量单元/回归测试
node scripts/check.mjs                                  # 静态自检 + node --check + node --test
node scripts/verify-release.mjs --offline . v0.3.33     # 只跑本地仓库门 1–3
node scripts/verify-release.mjs . v0.3.33 github:nircikt/magpie-dumate#<sha>  # 完整七项门
npm pack --dry-run                                      # vendor/device_info.node 必须在清单里
```

`scripts/check.mjs` 覆盖：UTF-8 / U+FFFD / 控制字符扫描（源码、注释、测试、文档、脚本、工作流）；无本机绝对路径与真 token；`magpie.name` / 图标与源码 `PROVIDER_NAME` / `ICON` 一致；package version 与本地 tag 离线一致性；`files` 白名单完整且不含夹具目录；DETAILS 环境变量表与主力模型数量/ID 对齐源码；`node --check` 全 `src/*.mjs` + `index.mjs` + `scripts/cli.mjs`；执行 `node --test`。

`scripts/verify-release.mjs` 七项门：① 工作树干净 ② HEAD == 本地 tag commit ③ package.json version == tag 版本 ④ GitHub Release 存在且非 draft ⑤ 远端 tag commit == HEAD ⑥ magpie 已注册该插件且为 on、provider 已开启 ⑦ 装机版本 == 发布版本（并核对注册 spec 的 sha 与 HEAD 一致）。任一项失败 exit 1 并打印明确原因；`--offline` 只跑本地项 1–3。

CI：`.github/workflows/plugin-check.yml` 在 Node 22 matrix 上运行 `node --test` 与 `node scripts/check.mjs`。

节流/超时/图片参数在模块加载时读取，改完要重载插件（`magpie plugin off/on github:nircikt/magpie-dumate`，不重装、不动账号）：

## 环境变量

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `MAGPIE_DUMATE_MIN_INTERVAL_MS` | `10000` | 基础发起间隔（10 秒）；`0` = 只串行不间隔 |
| `MAGPIE_DUMATE_BACKOFF_BASE_MS` | `30000` | 遇 429 后的退避下限，之后每次 429 翻倍（上限 5 分钟） |
| `MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS` | `45000` | 上游**首字节**超时：DuMate 被限流时会把连接挂住 60–90 秒，超时即断、让串行队列继续前进（`0` = 不限） |
| `MAGPIE_DUMATE_BODY_IDLE_MS` | `45000` | **正文空闲**超时：上游先回 200 SSE 头、随后只发心跳、正文永不吐出时，超过此时长没有真实负载事件就注入报错并结束流（`0` = 不限） |
| `MAGPIE_DUMATE_ERROR_BODY_MS` | `10000` | 429/403/400 错误体读取上限，超时即取消并释放连接（`0` = 不限时）；错误体另有 64KB 体积上限 |
| `MAGPIE_DUMATE_CONSOLE_TIMEOUT_MS` | `15000` | console 家族请求（额度/签到/任务/抽奖/用户信息等）的独立超时看门狗，宿主 fetchImpl 吞 `AbortSignal` 时也能超时收口并取消底层读取 |
| `MAGPIE_DUMATE_GATE_DIR` | `%TEMP%\magpie-dumate-gates`（系统临时目录下） | 跨进程闸门共享状态目录 |
| `MAGPIE_DUMATE_GATE_FILE` | 启用（未设置或非 `0`） | 设为 `0` 退回纯进程内闸门，不读写跨进程状态文件 |
| `MAGPIE_DUMATE_GATE_LOCK_STALE_MS` | `5000`（下限 `1000`） | 跨进程锁判死阈值（毫秒）；崩溃残留锁超过该时长且 PID 不活才可抢占 |
| `MAGPIE_DUMATE_IMAGE_TIMEOUT_MS` | `15000` | 单次远程图片下载（含 body 读取）超时，超时即 cancel reader 并释放连接 |
| `MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES` | 未设置（遵循选项，默认关） | 设为 `1` 强制开启远程图片下载（仅测试/高级用户，覆盖插件选项 `allow_remote_images`）；开启后仍仅允许 `https` 且经 DNS/私网/逐跳重定向校验 |
| `MAGPIE_DUMATE_IMAGE_MAX_COUNT` | `8` | 单次聊天请求最多内联的远程图片数量（下限 1） |
| `MAGPIE_DUMATE_IMAGE_MAX_BYTES` | `10485760`（10 MiB） | 单张远程图片字节上限（下限 1 KiB）；一次请求的图片总字节预算为单图上限的 2 倍 |
| `MAGPIE_DUMATE_IMAGE_TEST_MODE` | 未设置 | **仅测试用**：设为 `1` 时对 `.test` / 单标签主机跳过公网 DNS 解析校验（仍拒绝私网字面量与私网解析结果），便于离线单测；生产环境不要开启 |
| `MAGPIE_DUMATE_CLIENT_VERSION` | 内置 `1.0.100` | 覆盖客户端版本常量，用于上游提高最低客户端版本时的排障/兼容 |
| `MAGPIE_DUMATE_CLIENT_VERSION_URL` | 官方 `/client-version` 地址 | 覆盖客户端最低版本协商地址；只读取响应里的 `min`，失败时保留本地基线版本 |
| `MAGPIE_DUMATE_CLIENT_VERSION_TTL_MS` | `1800000`（30 分钟） | `/client-version` 协商结果的短 TTL 缓存；`0` 关闭缓存，每次现拉 |
| `MAGPIE_DUMATE_CLIENT_VERSION_CACHE_FILE` | `~/.cache/magpie/dumate-client-version.json` | 版本协商缓存文件路径（测试/排障可覆盖；只存版本与时间戳，不含凭据） |
| `MAGPIE_DUMATE_DRAW_TIMEOUT_MS` | `8000` | 抽奖请求的整次超时（毫秒）；超时即 abort 底层 fetch 并取消响应体 |
| `MAGPIE_DUMATE_DRAW_BODY_IDLE_MS` | `5000` | 抽奖响应体空闲超时（毫秒）；读取正文期间超过该时长没有新数据即取消 |

## 安全

- 不随仓库分发任何真实凭证；UA/版本号是官方客户端公开指纹常量。
- **出站范围**：除显式开启远程图片外，插件自身发起的网络请求只发往百度官方域名（`console.bce.baidu.com`、`dumate-svc.baidu.com`、`dumate.baidu.com`、`www.dumate.cn`；浏览器登录窗口会打开 `login.bce.baidu.com` 完成登录）。**远程图片 URL 默认拒绝**，因此默认情况下不会对本机或内网地址发起任何请求；只有开启 `allow_remote_images`（或 `MAGPIE_DUMATE_ALLOW_REMOTE_IMAGES=1`）后，插件才会对消息中的 `https` 图片 URL 发起本机请求——此时仍强制 DNS 解析后拒绝 loopback / 私网 / link-local / 保留段、`redirect:"manual"` 逐跳复验、限制数量/并发/字节/超时，下载得到的图片字节会以 data URI 形式随聊天请求发送至百度官方网关。
- **凭据存储**：凭据由 magpie 账号槽保管；插件自持副本、CLI 备份与设备 ID 只写 `~/.cache/magpie`（CLI 备份在 `_backups/`）。POSIX 下以 `0600` 创建并校验权限位；Windows 下 Node 的 mode 位不生效，依赖用户目录 ACL，文档不再宣称 Windows 上为 0600。`restore`/`import` 写回宿主前先备份宿主文件，备份失败即中止且不覆盖其它 provider 账号。
- **vendor 原生模块**：`vendor/device_info.node` 是官方客户端 N-API 模块原样分发（Windows PE），仅用于设备指纹派生；加载失败或不可用时回退纯 JS HMAC 与按账号哈希派生的虚拟设备，不影响登录与聊天。
