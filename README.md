# 百度搭子 DuMate · magpie 供应商插件（重构版）

把百度「DuMate 搭子」（千帆桌面端个人版）的聊天模型接进 magpie / OpenCode：
复用百度账号登录态，走官方网关 `dumate-svc.baidu.com`，积分额度、每日签到、模型目录一并接管。

- **包名**：`magpie-dumate-reborn`
- **provider id**：`dumate`（agent 里用 `dumate/<model>` 选模型）
- **许可**：MIT（见 [LICENSE](LICENSE)，第三方归属见 [NOTICE.md](NOTICE.md)）

> 本仓库是 [MYCF711/magpie-dumate-plus](https://github.com/MYCF711/magpie-dumate-plus) 的**重构版**（非 fork，独立新历史）。
> 重构重点：**修复「登录不了 / 登录了读取不到登录状态」**，并精简掉容易出问题的自动化模块。

## 修了什么（与上游的差异）

| 问题（实测 2026-12-06） | 重构版做法 |
|---|---|
| 登录成功后宿主重启/回写，`plugin-auth.json` 里账号消失（插件宿主内存态覆盖磁盘） | 登录成功时**同步写一份凭据副本**到 `~/.cache/magpie/dumate-auth-<uid>.json`；`magpie-plugin dumate restore` 一键写回宿主 |
| 凭据解析只认 `access` 的 `cookie:` 前缀，宿主一旦改写 access 就读不到登录态 | `credsOf` 三级回退：`access` → `metadata.cookieHeader` → `metadata.cookies` 重组 |
| 登录返回带超大 `metadata.cookies` 全量数组 + 非标准 `method:"auto"` | 对齐本机已验证可保存的插件形状：顶层 `type/access/refresh/expires/accountId/uid`，metadata 只留关键 cookie；`method:"code"` |
| 自动任务/抽奖/风控心跳模块庞大、默认开启、容易触发风控 | **移除**自动任务/抽奖/心跳；保留聊天 + 模型目录 + 每日签到（签到失败不阻塞） |
| 20+ 份文档、50+ 模块、层层间接 | 单入口 + 12 个 src 模块；README 即全部使用说明 |

## 安装

```bash
# magpie 里装（git 源，跟随默认分支）
magpie plugin add cat-clash/magpie-dumate-reborn
magpie provider on dumate
```

> 若你的 magpie 版本对 git 源插件处理有缓存，装完用 `magpie plugin update dumate` 或重启 magpie 刷新。

## 登录（三种方式，任选其一）

| 方式 | 说明 |
|---|---|
| **浏览器登录/注册（推荐）** | 点登录后打开一个隔离的临时 Chromium 窗口，在里面登录百度账号（可先注册，需手机验证码）。登录成功自动抓 Cookie 并导入；**窗口在导入成功后才关闭**，失败会保留窗口并在顶部显示原因。 |
| **从 DuMate 桌面客户端导入** | 只读 `%APPDATA%\qianfan-desktop-app\auth.json` + `.cookie-key`（AES-256-GCM 解密），多账号逐 profile 导入；**不写客户端目录**。 |
| **手动粘贴 Cookie** | 在浏览器登录 `console.bce.baidu.com` 后，从开发者工具复制完整 Cookie 请求头粘贴。 |

登录成功先打 `GET /api/dumate/user/info` 校验；卡片显示名取昵称，uid 取 `bceAccountId`。

## 登录态丢了怎么办（重点）

magpie 宿主在**重启 / 插件重装 / 内存态回写**时可能把账号弄丢（实测 2026-12-06：登录成功 5 秒后宿主重启，账号消失）。
本插件登录时已把凭据副本写到 `~/.cache/magpie/dumate-auth-<uid>.json`，恢复只需：

```bash
magpie-plugin dumate status    # 查看插件副本与宿主账号
magpie-plugin dumate restore   # 把副本写回 ~/.config/magpie/plugin-auth.json（自动备份原文件）
```

然后让宿主重读：

```bash
magpie plugin off cat-clash/magpie-dumate-reborn
magpie plugin on  cat-clash/magpie-dumate-reborn
magpie provider on dumate
```

> 写 `plugin-auth.json` 前请先备份：`Copy-Item ~/.config/magpie/plugin-auth.json ~/.config/magpie/plugin-auth.json.bak`。
> 直接改文件后，**在 magpie 未被重启前**它可能用内存态回写覆盖，所以恢复后务必执行上面的重载。

## 得到哪些模型

登录后 `provider.models` 拉 live `GET /gateway/apis/v1/models`，按白名单过滤内部路由/嵌入/画图模型。
目录接口整体失败回退内置快照；登录失效抛 `signIn: expired`。

聊天请求：默认 `max_tokens` 钳 32768（调用方更小值保留）；流式自动补 `stream_options.include_usage`；
纯工具 assistant 轮 `content:null`；远程 http(s) 图片本机下载转 data URI（≤10MiB、15s，失败保留原样）；
工具 schema 不动；**流式直通**（fetch 不读流，上游 Response 原样交回）。

## 插件选项

| 开关 | 默认 | 作用 |
|---|---|---|
| 与本机同设备 | 关 | 关：每账号独立虚拟设备指纹（推荐）；开：与本机官方客户端同设备。 |
| 显示全部模型 | 关 | 开：列出上游全部模型；关：只列主力聊天模型。 |

## 日常签到

聊天额度的卡片会显示积分余额；`auth.checkin` 调用 `loginBonusInfo` / `loginBonus` 完成每日签到，
积分数取服务端计数器增量，不读 POST 返回值（上游返回值可能是布尔 `true`，不是积分数）。

## 已知限制

- 推理模型的 `max_tokens` 给小了会得到「空正文」：推理内容计入输出预算，建议 ≥512（上游行为，插件不静默抬高）。
- 设备 ID 依赖 `vendor/device_info.node`（官方客户端 N-API 模块，随包分发）；不可用时回退纯 JS HMAC（MachineGuid）与虚拟设备。
- 本插件不主动发送风控心跳遥测；如遇账号被要求验证，请按官方客户端正常登录一次。

## 开发自检

```bash
node --test   # 单元测试（cookie 序列化 / 凭据回退 / 登录收尾状态机）
node --check index.mjs
npm pack --dry-run   # vendor/device_info.node 必须在清单里
```

## 安全

- 会话凭据由 magpie 账号槽保管；插件自持副本与设备 ID 只写 `~/.cache/magpie`（0600）。
- 不写 DuMate 客户端目录，不存 token 明文副本（网关 token 只在进程内缓存）。
- 不随仓库分发任何真实凭证；UA/版本号是官方客户端公开指纹常量。
