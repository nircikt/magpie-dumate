# 百度搭子 DuMate · magpie 供应商插件

把百度「DuMate 搭子」（千帆桌面端个人版）的聊天模型接进 magpie / OpenCode：
复用百度账号登录态，走官方网关 `dumate-svc.baidu.com`，积分额度、每日签到、模型目录一并接管。

- **包名**：`magpie-dumate`
- **provider id**：`dumate`（agent 里用 `dumate/<model>` 选模型）
- **许可**：MIT

## 0.3.27 全面自检——四路独立审计 + 覆盖率驱动，六项实证缺陷

v0.3.26 发布后按 dsh-plugin-dev §8 九门重审：真实 V8 覆盖率 99.00%，四路独立代理分审「未覆盖行 / 最近三版改动 / 核心热路径 / 发布装机门」，全部复现后一起修复：

- **（0.3.26 回归）空 tools + `tool_choice:"required"` → 网关 400**：0.3.26 为保护 `"none"` 保留所有字符串枚举，但 `"required"` 在无工具时自相矛盾。现在只删这种自相矛盾形态，`none`/`auto` 仍保留；并把「扁平 `{type,name}` 形式的 tool_choice」纳入同一规范化，避免悬空引用透传。
- **emoji 工具名拆代理对**：`normalizeToolName` 正则漏 `u` 标志，每个 emoji 膨胀 14 字符、星平面分支永不生效。加 `u` 后整码位编码，中文/emoji 均不碰撞。
- **额度卡吃上游脏数据**：分池路径没有像顶层那样挡负数，`{totalPoints:-5,usedPoints:-10}` 被报成「剩余 5 积分」；`used > total` 显示「已用 20/10」。现在两处同口径：`>=0` 才认、usedPct 夹到 `[0,100]`。
- **200 业务信封字符串码一律降级 502 kept**：`{error:{code:"rate_limit"}}` 经 `Number()` 变 NaN → 429 不进限流归一、401 不标掉线。新增精确码表映射 429/401/400/404，未知码仍保 502/kept（不靠正则猜）。
- **SSE 骗过空闲看门狗**：上游只发r\n` 时包体持续到达但正文永不到来，旧实现把 `d/a/t/a/:` 当正文无限续期。现在按行状态机排除空 data 行，真实正文仍正常续期。
- **`stream:"true"`/`1` 丢 usage**：只认 `=== true` 补 `include_usage`，而上游按 truthy 开流。现在三种 truthy 形态同口径。
- **提问预算落盘失败仍继续发请求**：`writeJson` 返回 false 被丢弃，重启后读旧盘值 → 每日 10 条闸退化成每进程 10 条。现在落盘失败即停手并回滚预扣。
- **CLI `--uid` 解析收口**：`--uid --force` 不再把选项当 uid；两式冲突明确报错，不再静默挑一个。

验证：全量 **484/484**（新增 `tests/round15.test.mjs` 28 条钉子），U+FFFD = 0；九项发布门全过；装机 68/68 文件 SHA256 与 tag 一致。

## 0.3.26 四项真 bug 修复——含上一版自引入的预算回归

0.3.25 发布后双路深审又抓到 4 个实证/静态可证的缺陷，全部在本版修掉：

- **（0.3.25 回归）token 本地失败白扣 query 预算**：`getBearer` 在预扣之后执行，token 服务抖动时零请求却占 1 条额度，同日重试无额度可用。现把 `getBearer` 提到预扣前，预扣后立即 `save()` 落盘；真正发请求失败仍照扣（每日闸按发出数）。
- **字符串 `tool_choice` 被整条删除**：`"none"/"auto"/"required"` 是合法枚举，与工具名无关。旧版无差别 `delete`，`"none"` 退化成 auto，模型可越权调工具。现字符串原样保留，只删指向悬空工具的对象形式。
- **中文工具名碰撞导致强制调错工具**：`查询天气`/`查询股票` 旧口径都压成 `____`，后者被当重名丢弃；`tool_choice` 指向后者时也 norm 成 `____`，反而命中存活的前者。现非 ASCII 字符编码成 `_uXXXX_`，超长用 hash 后缀防截断碰撞，工具名与 `tool_choice` 共用同一规范化函数。
- **`restore --uid=X` 等号形式被静默忽略**：旧版只认空格形式，等号形式退化为「恢复全部备份账号」。现两种形式都支持，缺值报错退出。

验证：全量 **456/456**（新增 `tests/round14.test.mjs` 14 条钉子），U+FFFD = 0。

## 0.3.25 任务提问闸口修复——单模型 + 预算按发出数预扣

0.3.24 发布后的双路深审找到一处真 bug：`src/tasks.mjs` 的 `askWithFallback` 对 429/5xx 会按三个候选模型把同一条 `QUERY_INPUT` 任务连发三次。429 是账号级限流，换模型只是再撞两次；而 `state.queries` 只在提问**成功**后 +1，失败发出的请求不计数——README 承诺的「每日提问 ≤10 条」实际可放大到 30 条。

- **删掉模型回退**：`askWithFallback` 与三候选表删除，只问 `freeTaskModel` 指定的免费档。429 立即停手，不发僵尸请求。
- **预算按发出数预扣**：`state.queries` 在发请求**之前** +1，失败不回滚；每日闸从此是发出数的硬上限，不再是成功数的上限。
- **deadline 守卫下沉**：预算耗尽时 `sendTaskQuery` 直接抛错、零请求，防止单模型路径把僵尸提问从后门放回来。
- **回归证据**：修复前探针实测 429 下 `fetchImpl` 被调用 **3 次**；修复后同一探针 **1 次**，且三条任务 / 预算 2 时只发 2 条请求。全量 **442/442**。

## 0.3.24 优化收口——自检全量化、数值口径归一、缓存惰性清扫

本轮不再改行为语义，只收敛前三轮暴露的工程性问题：

- **自检全量化**：`npm test` 与 `npm run check` 原先只跑 `tests/mount.test.mjs` 一个文件，报「自检通过」时其余 439 条根本没跑。现两者统一为 `--test-reporter=tap` + `tests/**/*.test.mjs`，实测 440/440。
- **数值口径归一**：新增 `src/num-util.mjs` 单一口径，提供 `num`（非上报场景）、`strictNullableNum`（未报返回 null）、`strictNum`（累加缺值返回 0）。`checkin`/`tasks`/`usage` 三处重复实现删除。第十四轮四个积分/额度缺陷的根因就是同一语义三处各写各的，收敛后杜绝复发。
- **死代码清理**：`browser-login.mjs` 的 `getJson` 全仓零调用，删除。
- **缓存惰性清扫**：usage 的 `cache`/`inflight` 挂 globalThis 跨宿主实例复用，原先只写不清会随账号数单向膨胀。现每次查询每分钟最多扫一次，清过期缓存条目与已 settle 的单飞孤儿。

验证：全量 **440/440**，源码 `node --check` 全过，U+FFFD = 0。

## 0.3.23 测试自洽性修复——clean clone 可复现全绿

0.3.22 的源码修复全部有效，但**从已发布 tag 全新克隆后跑不出 440/440**：三份新收编的测试把路径钉死在审计会话的临时目录上，那些目录按收尾规矩被清理后，clean clone 直接崩。发布物必须自己能验证自己，故本轮只修测试、不动源码。

- `cov-sys`：`process.chdir` 到写死的会话临时目录 → 目录不存在时整个文件在加载期 ENOENT 崩（`not ok tests\cov-sys.test.mjs`）。改为自建 `mkdtemp` 临时根。
- `cov-chat`：缺陷 1 的子进程驱动器 `hang-child.mjs` 按绝对路径指向会话临时目录 → 子进程立刻失败退出，哨兵拿不到 `DONE`，把「已修好」误报成「仍死循环」。改为按 `import.meta.url` 取同目录兄弟文件。
- `cov-biz`：home 隔离目录写死在会话临时目录 → 与并行会话互相污染，目录被清理后失效。改为自建 `mkdtemp` home。
- 顺带把 `cov-chat` 里写死的 node 绝对路径换成 `process.execPath`，`cov-browser` 的仓库定位改为**优先本测试所在仓库**——原先优先绝对路径，会让红证对照（把测试拷进基线快照跑）仍然 import 已修好的原仓库，缺陷证明失效。

### 验证
- 从 `v0.3.22` 全新克隆：修复前 **394/396**（2 败均为上述路径问题），修复后连跑三次 **440/440**。
- `tests/*.mjs` 全量扫描：零绝对路径、零会话临时目录依赖。
- 源码零改动；装机 18 个文件与发布 tag 逐一 SHA256 一致。

## 0.3.22 覆盖率驱动补审（第十四轮）——14 类缺陷，行覆盖 79.20% → 98.80%

上一轮靠人肉挑文件，漏掉了最大盲区。本轮改成**覆盖率驱动**：先测出哪些行从未被任何测试执行过，再按精确行号分五路逐个驱动，让没跑过的分支自己暴露问题。

**先纠正一个测量错误。** `node --test --experimental-test-coverage` 的聚合表**不跨进程求并集**：同一份代码，单跑 round13 得 chat.mjs 76.38%、单跑 throttle 得 73.62%，全量聚合却报 55.11%——比任何单跑都低。上一轮据此宣称的「42% 分支未执行」是错的。本轮新增 `scripts/coverage-map.mjs`，直接读 `NODE_V8_COVERAGE` 的每进程原始 JSON 求并集（每进程先各自涂完再按位 OR，否则后一个进程的 count:0 会把前一个的命中清零）。真实起点是 **79.20%**，不是 71.51%。

### 进程冻结与跨进程互斥（chat 闸门）
- **同步死循环冻结整个进程**：锁路径被目录占据时，`openSync wx`→EEXIST → `lockIsStale`→true → `unlinkSync`→EPERM 被吞 → `continue`。该分支无 await、无 sleep、无次数上限，tight 同步循环彻底饿死事件循环，进程内所有请求与定时器停摆。现识别目录占位直接退回进程内闸门，stale 删不掉时退避并计次。
- **瞬态读错误删掉活锁**：mtime 新鲜 + PID 活着的锁，仅因 `readFileSync` 撞 EPERM/EACCES/EBUSY（AV 扫描、ACL）就落进 `catch → return true`，活锁被 unlink，请求立即发出——跨进程互斥被一次读抖动破坏，并发 burst 重现 429 风暴。现瞬态失败保守判活，只有 ENOENT 才按可抢处理。
- **退避只升不降**：连续 3 次成功刚把 interval 减半，`persistGate` 的 else-if 又用 `reserveStart` 写入的旧 interval 覆盖回去，账号被长期困在 429 退避里，「连续 3 次成功回落」形同失效。现只在共享态 `updatedAt` 更新时才采纳更大 interval。

### 每日奖励（签到 / 任务 / 抽奖）
- **读登录态抖动被当成账号门槛**：`getAuth()` 抛错（桌面 auth.json EIO 之类）返回 `ineligible`，而宿主只在 `failed` 时当天重试 → 那天的签到、任务、抽奖永久丢。同仓 usage 对同一场景按抖动处理，口径自相矛盾。现改报 `failed`，`ineligible` 只留给「未登录」这类真门槛。
- **任务部分失败被报成 claimed**：只看 `completed`/`listFailed`，忽略 `r.failed`。单个 complete 撞 500 抖动时宿主不重试，当天任务奖励丢——直接违反本文件自述契约。现 `r.failed > 0` 即上报 failed 并附「任务×N 失败」。
- **假抽奖**：`Number(j.code)` 让 `{code:null,message:"系统繁忙"}` 命中 `Number(null)===0` 的成功码，drawLoop 把被拒的抽奖计成已抽（draws++、本地 remaining--），错误被吞。现与 console-api 同一套严格 codePresent 判定。
- **编造积分**：`{reward_points:true}` 经 `Number(true)===1` 汇总成「+1 积分」并直接展示给用户。奖励累计改用 strictNum（拒布尔/对象/空白串），与 usage/newuser 同口径。

### 额度（usage）
- **「报了 0」被当成「没报」**：`authoritative` 要求 `topTotal > 0`，于是总账明确 0/0（无 active 包、已耗尽）的账号被报「额度未知」；而分池路径对 0/0 如实报告——同语义两条路径不一致，路由无法识别其已耗尽。现改 `>= 0`。
- **跨账号互串额度**：空 uid 账号的缓存键取 cookie 头前 24 字符，同机浏览器两账号共享 BAIDUID → 前缀必然相同 → 账号 B 在 60s 内拿到 A 的 used/total，对 B 即编造。auth-store/CLI 早已用完整 cookieFingerprint 区分，这里同口径。

### 登录与自愈
- **browser/manual 续期不同步自持备份**：Cookie 长期稳定时每次 refresh 都滚动续期 `expires`，备份的 expires 却冻结在登录时刻+7d（只在 Cookie 头轮换时才 syncBackup）。宿主丢凭据后 `restore` 用 `expires || now+7d`，备份里已过期的 expires 是 truthy → 原样写回一条立即过期的记录，救不活账号。desktop 分支每次都同步，这里补齐同语义。
- **关掉登录窗口后死等满超时**：等待循环从不检查子进程存活，用户关窗后宿主 callback 挂满默认 5 分钟，最后报误导性的「登录超时：没有拿到 bce-sessionid」。现注入 `isAlive`，窗口一关立刻报「浏览器窗口已关闭，登录中止」。
- **一次性 profile 静默泄漏**：`rmSync` 退避梯 sleep 在失败之后且用本次 ms，实际重试落在 0/0/200/700ms，注释想要的第 4 次（~1000ms）从未发生；Windows 文件锁常在 kill 后 ~1s 才释放，于是「导入成功」但 profile 泄漏在 %TEMP%，末次失败还空睡 1s 且不报错。现先睡再试，四次都失败时 warn 上报。

### 连接泄漏与 schema
- **401 刷新 token 失败回 503 前未 cancel 原 body**：重试路早有 cancel，这条早退路漏了，上游 socket 挂着等 GC，反复即泄漏。
- **`type:["null"]` 被改成 object**：它等价 `{"type":"null"}`，是联合里合法的可为空分支；改成 object 后唯一合法载荷 `null` 永远不满足 schema，模型再也产不出合法参数。现找不到非 null 具体类型时保留 `"null"`。

### 验证
- 新增 **204 条覆盖率驱动测试**（biz 30 / browser 32 / chat 46 / sys 45 / wiring 51），对 shipped 0.3.21 原源码实测 **17 红**，修复后全绿；全量 **440/440**。
- 真实并集行覆盖 **79.20% → 98.80%**（3950/3998）。剩余 48 行全部为死代码或需真实故障注入的防御兜底，已逐行分类记录。
- 修正了一条**错误的存量测试期望**：原「共享更旧但更大 → 取大」正是退避只升不降的成因，已改钉为「更旧不得覆盖本地回落」并写明理由。## 0.3.21 补审最大盲区（第十三轮）

上一轮宣称「13 类全修」时，全仓最大的文件 `src/chat.mjs`（922 行，真实聊天走的路径）根本没进审计范围。本轮实测覆盖率暴露了这个盲区：**全仓行覆盖 72.47%、分支覆盖 56.82%**，其中 chat.mjs 分支覆盖仅 **28.10%**、cli.mjs **24.07%**、index.mjs **39.39%**。本轮专审 chat.mjs 与 schema 链路，确认 9 类缺陷、排除 22 项候选。

**请求挂死与连接泄漏**
- **带远程图片的聊天请求永久挂死**：`inlineRemoteImage` 的 15s 看门狗只 race fetch 本体，body 读取循环无任何超时。图片服务器回了头之后 body 挂住，就永远停在 `reader.read()`；而 `rewriteChatBody` 在闸门前 await 它，UPSTREAM_TIMEOUT 覆盖不到这段 → 整条请求无限挂起、promise 僵尸。宿主 fetchImpl 会吞 AbortSignal（代码自述实测），`ctl.abort()` 救不了。现看门狗覆盖整个下载并直接 cancel 正在读的 reader。
- **图片超时后迟到的响应不 cancel**：主路 `send()` 早有 `raced → cancelBody` 处理，图片路径漏了，每次超时留一条未读未取消的连接等 GC，反复发图即 socket 泄漏。现同款处理。

**流式正确性**
- **活跃流被空闲看门狗腰斩**：只有含 `data:` 的分片才续期，同一个长事件的后续分片不续期。慢链路大 delta / 大 tool_call arguments 时，数据每 50ms 在到达却被判「无正文」，流被 cancel。现任何非 keepalive 字节都续期，用跨分片行状态机识别注释行（`": keep"` + `"alive\n\n"` 劈开也不误判），纯 keepalive 仍正确超时。
- **错误帧拼进半行 JSON**：注入超时错误帧时不管当前是否停在半行，客户端收到的是损坏的 SSE 行，JSON 解析必炸，用户看到断裂回答而非干净超时。现先补 `\n\n` 结束半行。顺带修正亚秒空闲报「0 秒」。

**错误映射一致性**
- **重试路死模型裸 400 透传**：401 换 token / 403 WAF 重试后撞上 BG-*/minimax-m4 等死模型时，首路映射 404 model_unavailable，重试路绕过映射直接回 400 → 宿主不搁置该模型，下次继续撞。现两路共用同一映射函数。
- **200 JSON 信封 429 丢 Retry-After**：信封重建不带原响应的 retry-after，宿主与闸门都不知该等多久，违反本仓库「429 必透传」契约。现经 extraHeaders 透传。

**工具参数可满足性（schema-fix，真实链路 loader→createChatFetch→fixChatBody→fixTool）**
- **数字 enum/const 被塞 type:"string"**：`{enum:[1,2]}`、`{const:7}` 修后永远满足不了，模型再也产不出合法参数。现按取值推断类型，混合取值不设 type。
- **指向 def 子路径的 $ref 被降级**：`#/$defs/Box/properties/count` 整串当 def 名，解不开 → 参数降级成 string，类型静默改变。现逐段解析 JSON Pointer，切段后逐段解转义。
- **$ref 同层 siblings 漏递归**：只 walk target，兄弟子树里的 $ref 原样留下，而 $defs 随后被删 → 悬空引用，网关 400。现合并前递归处理 siblings。
- **顶层 union 提升分支 required 废掉其它分支**：`anyOf:[{a必填},{b必填}]` 把 a 提到根层后，选 b 分支的合法载荷 `{b:1}` 在根层就被判缺 a。现 required 留在分支内（只有 allOf 可合并），properties 合并所有分支以免严格根砍掉一半联合。

验证：新增 15 条行为回归测试（round12 补 6 条 schema、round13 新增 9 条 chat），对 0.3.20 原源码实测 13 红，修复后全绿；全量 **236/236**。图片看门狗超时改为可用 `MAGPIE_DUMATE_IMAGE_TIMEOUT_MS` 覆盖（与既有 BODY_IDLE_MS 同款），使挂死类回归可在秒级验证。
## 0.3.20 全面自检修复（第十二轮）

三路并行审计（传输/凭据层、登录/请求体层、装配/CLI 层）加本机分区，共确认 13 类缺陷、排除 42 项候选。新增 28 条行为回归测试，对 0.3.19 原源码实测 20 红。

**凭据与登录可用性**
- **桌面导入账号每 12 小时掉线**：desktop 源 refresh 在 Cookie 未轮换时返回 undefined，expires 不顺延，宿主按 TTL 判死账号——尽管会话仍有效。browser/manual 分支对同款情形是显式续期的，desktop 漏了。现同语义续期并同步备份。
- **系统默认浏览器被漏掉**：`exeFromCommand` 对未加引号的 `C:\Program Files\...` 按空白切，路径截成 `C:\Program`，exists 必失败。现从串首非贪婪匹配到 `.exe`，空格留在路径里。
- **REG_EXPAND_SZ 被当成「浏览器没装」**：两处注册表读取只认 REG_SZ，`%ProgramFiles%\...` 形式返回空串。现两型都认并展开 `%VAR%`。
- **含引号的 Cookie 值被截断或清空**：build 侧贪婪剥引号会削掉值内容里的孤立引号（`say "hi"` 少一字符、单个 `"` 直接变空串），再用 `"` 包裹含 `"` 的值产出畸形头。现只剥成对且长度≥2 的外层引号，并选值里没出现的引号字符包裹；build/parse/extractCsrfToken 三处同口径。28 值往返穷举从 7 例不一致降到 3 例（余 3 例是官方客户端刻意的外层引号归一，已锁成显式契约）。

**数据正确性**
- **错误信封被当成功吞掉**：`Number(body.code)` 对 null/""/[]/false/空白串全是 0，`{code:null,message:"系统繁忙"}` 被判成功——登录校验空 result 也算通过、签到假成功、额度与任务静默丢数据。现与 usage/models 同口径严格归一。
- **无损瘦身把语义不同的消息合并**：`JSON.stringify(Infinity)==="null"`、`-0` 写成 `0`，非有限数与 null 算出同一 key 而被折叠，违反「删除内容逐字节等于保留内容」。现非有限数与 -0 各自独立 token。
- **401/403 路径回传失效压缩头**：`withSignIn` 重建 Response 保留 content-encoding/content-length，下游按头解压报 incorrect header check、按长度截断得到半个 JSON。现与 chat 的 decodedHeaders 同口径删两头。
- **两账号共享同一「独立虚拟设备」**：设备文件名对 uid 做有损 sanitize+截断，`acct:1` 与 `acct_1`、仅第 65 字符不同的 uid 都会碰撞，反风控隔离失效。现改用 uid 哈希保证单射，并读取旧文件名沿用既有设备 ID，升级不换指纹。

**每日自动化与重试**
- **永久性失败让成功的一天永远报 failed**（第十一轮修复自身引入）：404/活动未开放这类重试永远不会成功的失败也上报 failed，宿主当天反复重试一个已完成的日子。现区分永久与抖动：永久只记文案不改结论，抖动仍 failed 让宿主重试；429/5xx/网络错误一律仍算抖动。
- **drawLoop 丢失错误结构**：异常被压成字符串，永久判据只能靠文案猜。现保留 errorStatus/errorCode，按结构判定。
- **永久 403 连打三个 host**：token 备用 host 切换条件不看状态码，封禁/WAF 的 HTML 拒绝要连打全部 3 个 host 才报错，与文件头声明的契约不符。现 nonJson 限定 2xx。

**数据安全**
- **无备份覆盖宿主凭据还报成功**：CLI restore/import 的备份写入失败被静默 catch，打印误导文案后照常覆盖 plugin-auth.json 并输出「✓ 已恢复」，写坏其它 provider 账号无法回滚。现区分 ENOENT 与真实失败，备份失败即中止且不写回，退出码非 0。
- 原型名 cookie 在 selectCookies 中被 Object.prototype setter 吞掉（该导出当前无调用点，属潜伏加固）。

验证：28 条新测试对 0.3.19 原源码 20 红，修复后 28/28；全量 221/221。
## 0.3.19 每日自动化可靠性修复（第十一轮）

自动签到与自动抽奖本来就由宿主的每日 checkin 钩子驱动（北京时间每账号每天一次），无需插件自建定时器。本轮修掉一个会让「自动」静默漏掉的缺陷，新增 5 条行为回归测试。

- **子步骤失败被上报成 claimed，当天不再重试（奖励永久丢失）**：`outcome` 初始化为 `"claimed"` 后再未被改写，签到 POST 失败、任务列表读取失败、抽奖失败（含部分成功后的续抽失败）一律上报 claimed。宿主据此把当天记为已领完，不再重试，那天的签到积分与免费抽奖次数就永久丢了。现改为任一奖励步骤失败即 `failed`，宿主当天继续重试；重试安全，因为已签到走 claimedToday 幂等分支、任务走 done 列表、抽奖走 remaining=0，都不会重复领取。
- **任务/抽奖抛错被空 catch 吞掉**：原来 `catch {}` 让用户看不到任何原因。现把错误文案并入汇总消息。
- 已领完的正常一天（已签到 + 无剩余抽奖）仍为 claimed，不会让宿主对已完成的日子无限重试。

验证：5 条新测试对 0.3.18 原源码实测 3 红，修复后 5/5；全量 193/193。

宿主实测证据（本机 plugin-checkin.json）：`dumate|dumate = {"day":"2026-12-12","at":"2026-12-12T00:00:26+08:00","outcome":"claimed","msg":"签到+500 积分；抽奖×1（抽中50积分）"}` —— 每日自动签到与自动抽奖确实在无人干预下跑通。
## 0.3.18 全面自检修复（第十轮）

本轮重点复查第九轮改动本身，修掉 8 类缺陷，其中 2 类是第九轮修复自己引入的回归。新增 11 条行为回归测试。

- **Cookie 撇号吞掉后续全部 cookie（第九轮引入，凭据级）**：第九轮的引号感知切分在值的任意位置遇引号就进引号态，而 buildCookieHeader 并不给撇号加引号。`nick=O'Brien; BDUSS=SECRET; bce-user-info=CSRF` 被解析成一条 cookie，BDUSS 与 csrf 字段丢失；mergeSetCookies 还会因此认不出重名而追加出 `BDUSS=OLD; BDUSS=NEW`，服务端取旧值使轮换再次失效。现只有「值的首个非空白字符」是引号才开引号态。
- **到期预警被「额度未知」分支吞掉（第九轮引入）**：第九轮把 usedPoints 缺失的池整体排除后，runsOutAt 也一并消失，用户积分静默作废。现总量已知即按「尚未使用」估剩余照常预警，且「额度未知」分支同样输出 runsOutAt；对外报告的 used 仍严格不编造。
- **联合类型参数被清空**：顶层 parameters 是 anyOf/oneOf 时，fixTool 强注 type:object 后 properties 留空，工具全部参数悄悄消失。现取第一个带 properties 的分支提上来，组合键保留。
- **无 tools 时 tool_choice 悬空**：请求不带 tools 却带 tool_choice 时原样透传，网关报未知工具。现删除。
- **required 指向未声明属性**：严格工具（additionalProperties:false）或完全没声明属性时，悬空 required 会被后端判非法。现过滤掉未声明的名字。
- **新号福利编造奖励数字**：`Number(true)===1` 让布尔 points 变成「+1 积分」。现拒布尔/数组/空白串。
- **Set-Cookie 引号值被分号撕断**：与请求头同口径改用引号感知切分。
- **空 uid 账号备份互相覆盖**：空 uid 一律落 dumate-auth-default.json，第二个账号覆盖第一个，宿主丢凭据时只能救回最后登录的那个。现用 Cookie 指纹区分，与 CLI 账号键同口径。

验证：11 条新测试先实测 8 红（含 3 条补扫）后全绿；全量 188/188。另按「同类 bug 全库扫」复查 Number 强转、原型名赋值、Response 重建、toISOString、cookie 切分、错误属性六类模式在全部源码中的同型实例。
## 0.3.17 全面自检修复（第九轮）

本轮本地全读聊天链路 + 两路独立审计，修复 16 类缺陷，新增 20 条行为回归测试。

- 读 body 后重建 JSON/文本/SSE Response，剥除 content-encoding/content-length，防重复解压与截断。
- 合法 anyOf/oneOf 联合不再强注 type:string，保留 nullable 分支。
- schema 属性 __proto__ 保留为自有属性，防字段丢失与 required 悬空。
- tool_choice 跟随工具名规范化/截断；丢弃重名工具时保留仍有效的强制选择。
- Cookie 解析识别引号内分号，防 csrf 截断与幻影 cookie。
- Set-Cookie 轮换/删除清除全部旧同名项，防陈旧首份残留。
- 分池额度也严格区分 null 与 0，字段缺失显示未知，不虚报耗尽。
- 签到汇总保留后续抽奖失败前已成功次数、中奖内容及实物领取提示。
- 任务时间窗业务码读取 e.code，返还每日 complete 预算。
- remaining_draws:null 使用剩余次数递减兜底，防提前停止免费抽奖。
- live 模型目录安全写入原型名 ID；拒绝布尔/数组型 limit。
- 虚拟设备落盘失败后用稳定机器/账号种子降级，避免跨进程随机跳变。
- 本地 $ref 解码 JSON Pointer 的 ~1/~0；加自有属性守卫。
- 字符串 max_tokens/max_completion_tokens 先归一再钳制，保留调用方小限额。

验证：未修改 0.3.16 源码运行相同夹具 20/20 失败；修复后 20/20 通过，全量 177/177。撤销无可观测差异的原型 $ref 候选，纠正任务测试请求体匹配和排序后重新验证红证。顺带修复源码/旧测试 28 处历史 U+FFFD；不把注释修复算作功能 bug。
## 0.3.16 全面自检修复（第八轮）

本轮三路独立 fresh-eyes 审查 + 逐条红证复现，修掉 **12 处真实缺陷**（14 条红证测试先全红后全绿）：

- **csrftoken 写错值（凭据级）**：`extractCsrfToken` 要求 cookie 带 `domain`，而手动粘贴 Cookie 经 `parseCookieHeader` 解析出的形状没有 domain → 永远取不到 `bce-user-info`，回退成 uid 当 csrf；`fetchUserInfo` 在 302 合并 `Set-Cookie` 后也没从新头重取轮换后的 csrf。两者都会让签到/成长任务/抽奖的 console POST 带错 csrf 被拒。现与 `buildCookieHeader` 同口径（无 domain 视为匹配），并在合并后重取。
- **CLI 覆盖其它 provider 账号（凭据丢失级）**：`loadHostAuth` 用 `readJson(...,{})`，而 `readJson` 对 `JSON.parse` 失败静默回退空表——`plugin-auth.json` 半写/损坏时 `restore/import` 会把除 dumate 外**所有 provider 的账号槽抹掉**。现严格区分「文件不存在=空表」与「存在但损坏/非对象=中止」，损坏即非 0 退出且不写回。
- **浏览器 spawn 失败崩宿主**：`spawn(found.path,...)` 没挂 `error` 监听，路径存在但不可执行（目录/损坏 exe/权限）时 Node 的 `'error'` 事件变 uncaughtException 打死宿主，登录 callback 也拿不到 failed。现接住并让登录 Promise reject，清理路径不再空等 3s。
- **refresh 轮换后自持备份不同步**：`saveAuthBackup` 只在登录成功时写；refresh 吸收轮换 Cookie 后不更新副本，宿主凭据丢失后 `restore` 会写回**已失效的旧 Cookie**，自愈流程反而修不好。desktop 与 browser/manual 两条 refresh 路径现同步备份。
- **额度卡被一个畸形字段毁掉**：`toIso` 对越界正数（Date 上限 8.64e15）无 try/catch，`toISOString()` 抛 RangeError → 整张额度卡变「读取失败」，余额与路由全丢。现越界返回空、不输出 `runsOutAt`。
- **编造「已用 0」**：`Number(null)===0` 让显式 `usedPoints:null` 通过有效性判据，额度卡虚高、快耗尽账号被排到队首。新增 `strictNum`（null/undefined/布尔/数组/空白串一律 null），厂商没报就退回分池或如实「额度未知」。
- **实物奖品误标会员权益**：`prizeNoteOf` 仍严格 `=== "PHYSICAL"`，与已归一大小的 `isNonPointsPrize` 口径漂移；上游回小写 `physical` 时丢掉「需填联系方式领取」的关键提示。现两处同口径。
- **成功抽奖被误报失败**：`isNonPointsPrize({...} = {})` 的默认参数只挡 undefined，成功信封 `result:null` 解构 null 抛 TypeError → `draws` 已 +1 却返回 error 并中断循环，剩余免费次数不再抽。现 null 安全。
- **未登录 loader 不接管**：`return {}` = 不接管，宿主拿占位 apiKey 直连上游，用户看到上游裸鉴权错误体而非「请重新登录」（契约 V4）。现显式接管回 `401 sign_in_required` + `X-Magpie-Sign-In: expired`，与 `createChatFetch` 内既有 401 同口径。
- **静态兜底缺 fellBack 标记**：`provider.models` 的无 auth / 无 cookieHeader / 无设备三条早退返回裸静态表，宿主会把它当真实 live 目录持久化/裁剪。现三条都挂 `magpie.fellBack`。
- **CLI 重复导入产生重复账号**：旧版桌面单账号回退的 `bceAccountId=""`，`findKeyByUid` 对空 uid 返回空 → 每次导入都随机新建键。现按「uid → 同 Cookie 复用 → Cookie 指纹稳定键」取键。
- **CLI 备份落在会被清理的目录**：备份原写 `MAGPIE_HOME/plugin-auth.json.bak-*`，命中 H3（宿主轮换清理陌生命名 bak），配合上面的覆盖事故会变成永久丢失。现写 `~/.cache/magpie/_backups/`（magpie 目录之外）。
- 回归测试 **157/157** 通过（新增 R8-1..R8-14 十四条，覆盖上述每一处；先实测 14/14 全红再修至全绿）。

## 0.3.15 全面自检修复（第六轮）

- **错误体读取 0=不限时语义不一致**：第五轮新增的 `errorBodyText()` 用 `setTimeout(ms)` 做空闲上限，但 `MAGPIE_DUMATE_ERROR_BODY_MS=0` 时 `setTimeout(0)` 会**立即触发**→ 错误体永远读不出（429 永远兜底文案、403 永远判不了失效、400 永远不映射）。而 `UPSTREAM_TIMEOUT_MS` / `BODY_IDLE_MS` 的 0 都是「禁用」语义。统一为 `ms<=0` 不限时直读。
- **错误体无体积上限可 OOM**：`errorBodyText()` 原来把整个错误体读进内存无上限，上游回超大错误体（恶意/异常）会读爆内存。加 **64KB 体积上限**：单块超预算只留剩余额度即截断取消，错误体通常 <1KB、匹配关键词前 64KB 足够。
- 回归测试 **141/141** 通过（新增 R6 两条：ms=0 完整读出、256KB 错误体截断到 64KB 并取消释放）。vendor `device_info.node` SHA256 校验 OK。

## 0.3.14 全面自检修复（第五轮）

- **错误体读取挂死（B）**：首字节超时只覆盖请求/响应头、200 JSON 有独立空闲看门狗，但 429/403/400 的错误体读取在两条路径之外——上游回错误状态后把 body 挂住不吐时，原来 `await res.json()` / `await res.clone().text()` 会让请求**永久挂死**、串行节流队列整条堵死。新增 `errorBodyText()`（reader 直读 + 10s 上限，超时即 cancel 释放连接），429 归一 / 403 登录判定 / 400 死模型映射三处全部走它：读不出内容时 429 给限流兜底文案、403 保守透传不杀账号、400 不误映射。可用 `MAGPIE_DUMATE_ERROR_BODY_MS` 调上限。
- **SSE 包装流 cancel 的 unhandledRejection（A）**：`withBodyIdleTimeout` 的 cancel 回调里 `reader.cancel(reason)` 未接拒绝 Promise——源 reader 已 error 时 cancel() 返回**拒绝 Promise**（非同步抛），会变成 unhandledRejection 崩宿主。补 `?.catch?.()`（与第三轮同型修复，此处遗漏）。
- **图片下载连接泄漏（C）**：`inlineRemoteImage` 三条早退路径（非 200 / 非图片 MIME / content-length 声明超限）直接 `return null` 不消费 body，未读响应悬着占住连接。三条路径补 `cancelBody(res)` 主动释放。
- 回归测试 **139/139** 通过（新增 R5 六条：cancel 拒绝 Promise 不外泄、429/400/403 挂住体限时限行、errorBodyText 超时取消、图片早退三路径释放）。

## 0.3.13 全面自检修复（第四轮）

- **模型目录策展（实测每个 id 的最小 chat 请求）**：上游 `/models` 列 58 个模型，但其中 **BG-6-S/6.1-S/6.2-A/6.2-S、minimax-m4、glm-54、ernie-v55-flash-preview、doubao-seed-2-1-lite** 经 OpenAI 兼容聊天路径一律被网关回 `400 required headers invalid`（官方客户端走专有协议，第三方接不了）。这些死模型原来被当主力暴露，用户选到就用不了（GUI 红叉）。现从默认主力目录与静态兜底剔除，并补入实测 `200` 可用的 **kimi-k3、qwen3.8-max、qwen38-flash、glm-5、doubao-seed-2-0-pro、qwen3.5-397b-a17b、qwen3.5-35b-a3b、ernie-4.5-turbo-vl-32k**，默认主力 11 → **14 个全可用**。
- **GPT 系列**：上游 `/models` 无任何 GPT 模型，`gpt-4o` 实测 `404 invalid_model「api not registered」`——DuMate 不提供 GPT，非插件可修；目录不再列任何 gpt-*。
- **静态兜底能力按实测**：收图/视频的主力（deepseek-v41-flash、kimi-k31/k3、qwen4-max、qwen3.8-max、qwen38-flash、glm-53-flash）`attachment`/`capabilities.input.image` 改为真（原来兜底时全标 `attachment:false`，live 失败回退就静默关图片能力）；纯文本主力不误标。
- **死模型错误可读化**：聊天路径把网关 `400 required headers invalid` 映射成**模型级 404 `model_unavailable`**（只搁置该模型、`signIn:kept` 不杀账号），附「请改用主力模型」提示；普通 400 原样透传不误伤。
- 回归测试 **133/133** 通过（新增 R4 目录策展/死模型过滤/静态能力/live 模态/400→404 映射共 6 条，重写目录相关断言为主力表驱动）。

## 0.3.12 全面自检修复（第三轮）

- **永挂/泄漏**：`device_info.node` worker 静默退出（exit 0 无消息）不再让设备派生 Promise 永挂（原来整条登录/请求链卡死）；浏览器登录的 CDP 调用加 5s 超时 + ws close 落定（页面跳转/渲染崩溃不再挂死登录轮询）；登录失败路径等浏览器真正退出再删一次性 profile（Windows 文件占用不再泄漏 `%TEMP%\dumate-login-*`）；`writeJson` rename 全败时清掉 tmp（`~/.cache/magpie` 不再积 `*.tmp-*` 垃圾）。
- **转发/重试**：401/403 重试每次重新生成 `X-Dumate-Request-Id`/`Traceparent`/`Baggage`（上游不再把重试当重复请求）；被丢弃的 401/403/429 原响应 body 读尽或取消（连接不再挂着等 GC）；403 WAF 的 3s 等待可被用户取消打断（取消映射 499，不再照发重试）；`cancel()` 对 locked 流返回拒绝 Promise 的坑统一接住（不再 unhandledRejection 崩宿主）。
- **任务/抽奖**：任务提问外层超时后候选循环立即停发（不再僵尸扣费）；draw 专用 POST 与 console-api 同源头部（channel/version/UA 不再漂移）、成功码归一 `0/200/"0"/success:true`、正文读取失败带分类、HTTP 401 一律会话失效而 403 WAF 不杀账号；`prize_type` 大小写不敏感。
- **装配/额度**：`loadModels` 与登录/续期的 `fetchUserInfo` 补上宿主注入 `options.fetch`（第二轮遗漏的三个调用点）；usage 缓存/单飞表挂 `globalThis`（gateway 与 GUI 多实例共享，同账号并发只打一次 quota）；登录成功对象 `type:"success"` 最后写。
- 回归测试 **126/126** 通过（新增 W1/D1/D2/B1/T3/DR1/SSE 遗留/usage 单飞共 16 条）；cli 测试清理改挂 `after()`，不再泄漏 `%TEMP%\dum-cli-*`。

## 0.3.11 全面自检修复（第二轮）

- **并发/错误映射**：body 空闲看门狗只套 `text/event-stream`，200+JSON 错误信封解 body 归一业务码（契约 A1）；`data:` 跨分块拼接检测，不再误杀健康流；看门狗改 pull 驱动保留背压；首字节超时真正 `abort` 底层 fetch 并丢弃迟到响应（不再僵尸泵）；`UPSTREAM_TIMEOUT_MS=0` 不再连带关掉 body 看门狗；客户端取消映射 **499**（不当 504 失败）；401/403 重试撞 429 走同一套归一（防宿主重试风暴）；429 透传 `Retry-After`；图片内联下载加内部看门狗 + 流式 10MiB 上限；非法头/请求体/`getOutputLimit` 异常包成错误响应。
- **工具清洗**：畸形 `anyOf/oneOf/allOf` 非数组不再炸请求；本地 `$ref` 先内联再删 `$defs`（不留悬空引用）；空 `arguments:""` 归一 `{}`；缺 type 有 `items` 推断 array；tuple `items` 保留数组；工具名按 `^[A-Za-z0-9_-]{1,64}$` 规范化 + 重名去重；扁平 tool 形状归一成嵌套。
- **console-api**：body 读取错误进 `apiError` 信封；成功码归一 `0/200/"0"/success:true/缺 code 带 result`；HTML 登录页判定收紧（WAF/维护页不误杀账号）；`Set-Cookie` 删除语义（`Max-Age<=0`/过期）移除该 cookie；`user/info` 超时归类与 `request` 一致（504）。
- **CLI**：`restore/import` 写回 `type:"oauth"`（宿主续期调度才认，自愈闭环不再被打断）；失败路径退出码非 0；`--uid` 缺值报错；新账号 key 查重；空 uid 不匹配。
- **装配**：`body_dedupe` 改 getter 运行时切换即生效；live 失败回退静态挂 `magpie.fellBack` 标记；全链路改用宿主注入 `options.fetch`（代理/路由）。
- 回归测试 **110/110** 通过（新增 S1-S7、K1-K5、C1/C4/C5、CLI 退出码等 22 条断言）。

## 0.3.10 全面自检修复

- 跨进程闸门补锁所有权 token、原子状态写（tmp+rename）、Windows 瞬态 fs 错误重试、stale 锁下限 1s/默认 5s；慢响应回写不再把共享 `lastStart` 回退；401 重试里的取消/网络错不再误标 `signIn:expired`；只有 2xx 计入退避回落。
- `auth.refresh` 校验 `user/info.bceAccountId` 与账号记录一致，Cookie 串号时不续期。
- 静态兜底模型同时写 `tool_call`/`toolcall`，动态兜底不再静默关工具；静态 `capabilities.output` 写全五类布尔。
- `body-slim` 豁免旧式 `function_call` 轨迹；`usage` 无额度数据时省略 `used/amount/limit`，`runsOut` 不超过剩余总量，错误路径保留 `signIn:kept`；`outputLimits` 按账号分桶。
- 回归测试 **88/88** 通过（新增锁阻塞/stale 自愈/损坏状态/慢响应回退、身份串号、5xx 保留、legacy function_call、额度未知/runsOut 钳制等断言）。

## 0.3.9 修复摘要

- 账号级节流闸门补上**跨进程**协调：`globalThis` 只在同一 `magpie-bun.exe` 内共享，网关/GUI/后台任务各起 host 时原来仍会并发 burst。现在用 `%TEMP%\magpie-dumate-gates\<sha256(account)>.json` 共享 `lastStart/interval`，原子 `.lock` 保护「读状态→抢发起时间→写状态」；429 抬高的退避间隔也会被其它进程读到。
- 锁只覆盖毫秒级状态读写，不覆盖网络请求；崩溃残留锁按 mtime/PID 判死。`MAGPIE_DUMATE_GATE_FILE=0` 可退回纯进程内闸门，`MAGPIE_DUMATE_GATE_DIR` 可指定状态目录。
- 回归测试 **75/75** 通过（0.3.8 的 73 项 + 2 项跨模块实例共享状态断言）。

## 0.3.8 修复摘要

- 请求体无损去重不再误删并行工具结果（同 content、不同 `tool_call_id`）；工具轨迹整段豁免。
- `显示全部模型` 开关从死代码变成真实过滤：默认只列 11 个主力聊天模型，开启列出全部 live 模型。
- 静态快照移除已下线的 `gpt-6-sol` 等旧 ID，换成当前 live 目录里的主力模型。
- 浏览器/手动粘贴登录在 7 天 TTL 到期前会用现有 Cookie 重新校验并顺延；真失效才标账号 expired。
- `token/get` 现在依次尝试主站 + 两个备用 host（仅网络/非 JSON/5xx 才切），少一个备用路径的可用性缺口。
- 积分卡片优先用上游顶层 `totalPoints/usedPoints` 总账（旧口径只算 active 分池，实测少显示 3340 积分），并透出「模型限流中」。
- 回归测试 73/73 通过（原 62 项 + 11 项新断言）。

## 功能

| 能力 | 说明 |
|---|---|
| **三种登录方式** | ① 浏览器登录/注册（自动抓 Cookie，隔离临时窗口，不碰日常浏览器数据）② 从 DuMate 桌面客户端只读导入（多账号逐 profile，AES-256-GCM 解密）③ 手动粘贴 Cookie |
| **登录态自愈（0.3.8 补强）** | 登录成功即把凭据副本写到 `~/.cache/magpie`（0600）；宿主重启/回写导致账号丢失后，`magpie-plugin dumate restore` 一键写回。桌面源重读客户端；浏览器/手动粘贴源在到期前用现有 Cookie 实测 `user/info`，有效就顺延 7 天，真失效才报 `signIn:expired` |
| **实时模型目录** | 登录后拉 live `GET /gateway/apis/v1/models`；默认只列 11 个主力聊天模型，打开「显示全部模型」列出全部（实测 35 个），仍过滤内部路由/嵌入/画图模型；目录接口失败回退内置快照（0.3.8 已换成当前实存 ID） |
| **聊天直通** | Cookie → 网关 Bearer token（服务端约 24h，提前 5 分钟刷新）→ `chat/completions`；流式原样直通，不读流、不缓冲 |
| **请求体适配** | 默认 `max_tokens` 钳 32768（调用方更小值保留）；流式自动补 `stream_options.include_usage`；纯工具 assistant 轮 `content:null`；远程 http(s) 图片本机下载转 data URI（≤10MiB、15s） |
| **请求体修形（0.3.1）** | 网关比 OpenAI 官方严，`tools[].function.parameters` 必须是 `{"type":"object","properties":{…}}`：缺 `type` 补上、`type` 是数组收敛成单类型、布尔 schema 换成空 object、`required` 剔除非字符串、`tool_calls[].function.arguments` 强制字符串、空 `tools:[]` 连 `tool_choice` 一起删。修完再发，避免 `tools.function.parameters.type must be "object"` 这类 400 |
| **账号级节流（0.3.9）** | 同一账号的请求**跨进程串行**：进程内挂 `globalThis`，进程间用 `%TEMP%\magpie-dumate-gates` 共享 `lastStart/interval` 并原子抢锁；网关对话、GUI 模型测试、后台任务不会各排各的队。基础间隔 **10 秒**（≈6 次/分，`MAGPIE_DUMATE_MIN_INTERVAL_MS` 可调，0 = 只串行不间隔）；一旦上游回 429，间隔跳到 **≥30 秒**并按 `retry-after`/指数退避（上限 5 分钟），连续 3 次成功后再逐级回落，退避状态同步给其它进程。等待期间响应 `AbortSignal`：客户端取消（如 GUI 测试 60s 超时）的请求**不会**再发上游。体验版限流额度极低（实测 2 分钟 25 次请求即触发 `user_rate_limit_exceeded`，冷却 2 小时以上） |
| **上游 WAF 403 重试（0.3.3）** | 上游偶发 0.6s 内弹 Cloudflare 式拦截（`site owner has blocked access`，实测 gpt-6-astra）：非登录失效的 403 等 3 秒自动重试一次；登录失效 403 仍原样上报不重试 |
| **积分额度** | 卡片显示套餐与积分余额（分池统计，只算搭子活跃包），带到期预警；额度数据用于智能路由排序 |
| **每日签到 + 抽奖** | 自动调用 `loginBonusInfo` / `loginBonus` 领取每日积分（积分数取服务端计数器增量）；签到后顺手抽掉当天免费抽奖次数（`auto_draw` 选项，默认开；中奖自动入账，实物/月卡提示需在 DuMate 客户端领取） |
| **成长计划任务** | 签到后自动过一遍官方任务板：零成本行为类任务直接上报；提问类任务（`QUERY_INPUT`）用模型代答后上报（成本约 1-2 积分/条，奖励高于成本，模型自动回退）；手机端/邀请类任务不碰。奖励（积分/抽奖次数）自动入账 |
| **设备指纹** | `X-Dumate-Device-Id` 按账号独立虚拟设备（反风控隔离）；可选「与本机同设备」模式 |
| **错误语义** | 登录失效 → 401 + `signIn: expired`；429 重建为含「余额不足」的错误体让宿主 fail-fast（不再指数重试烧 40s，0.3.7）；上游 5xx → 503；模型级错误不杀账号 |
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

> `magpie-plugin` 这个 shim 由 bun 装在 `~/.config/magpie/plugins/node_modules/.bin/`，**不在普通终端 PATH**。
> 若提示找不到命令，用全路径或直接用 node 跑 CLI：
> `node ~/.config/magpie/plugins/node_modules/magpie-dumate/scripts/cli.mjs status`（`restore`/`import` 同理）。
> 失败时退出码非 0（无副本/写失败=1，未知命令=2），便于脚本判断。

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
- 能省的是**重复字节**：插件默认开启 `请求体无损去重` —— 只折叠逐字节相同的重复消息（相邻重复、重复 system、整段历史重复粘贴），删的是纯重复、不丢信息；请求体小于 1KB 直接跳过（快路径，不解析 JSON）。**工具结果带不同 `tool_call_id`、assistant 带不同 `tool_calls` 时永不折叠**（0.3.8 修复：旧版会把两个同内容的并行工具结果误删一个）。
- 输出 token 是扣费大头：`max_tokens` 已钳 32768（调用方更小值保留），推理模型给 ≥512 输出预算。

## 插件选项

| 开关 | 默认 | 作用 |
|---|---|---|
| 自动任务 | 开 | 签到后完成成长计划任务（零成本任务直接上报；提问类用便宜模型代答，成本约 1-2 积分、奖励更高）。 |
| 自动抽奖 | 开 | 每日签到后抽掉当天免费抽奖次数（中奖入账；实物/月卡提示需在客户端领取）。 |
| 与本机同设备 | 关 | 关：每账号独立虚拟设备指纹（推荐）；开：与本机官方客户端同设备。 |
| 显示全部模型 | 关 | 开：列出上游全部模型；关：只列主力聊天模型。注意宿主已缓存的旧模型不会因插件过滤自动删除，需 `magpie provider models dumate -<model>` 逐个移除 |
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
