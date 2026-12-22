// tests/round15.test.mjs —— 0.3.27 全面自检（四路独立审计）实证出的 6 类缺陷回归钉子。
// R15-1 required 与「无工具」自相矛盾 → 网关 400（0.3.26 修字符串保留时引入的回归）
// R15-2 扁平 {type:"function",name} 形式的 tool_choice 未规范化 → 悬空引用透传
// R15-3 emoji 工具名按 UTF-16 码元拆代理对 → 每个 emoji 膨胀 14 字符，更易撞 64 截断
// R15-4 usage 分池负数被当真实额度 → 「剩余 5 积分」「已用 -10 / -5」
// R15-5 200 信封业务码是字符串时一律降级 502 kept → 429/401 语义全丢
// R15-6 SSE 空 data 行 / 无工具时的预算落盘失败
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// BODY_IDLE_MS 是模块加载期常量，必须先设环境再动态 import。
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "200"
// 单元测试不等待真实 10s 账号级节流（否则同账号多用例会串行等满间隔，整套 >3 分钟）。
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
// 429 退避下限默认 30s；这些用例连续打多个 429 信封，测试里关闭真实等待，只验证语义。
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "0"
// 闸门状态文件隔离到临时目录，避免与真实会话互相影响。
const GATE_DIR = mkdtempSync(join(tmpdir(), "dumate-r15-gates-"))
process.env.MAGPIE_DUMATE_GATE_DIR = GATE_DIR

const REPO = fileURLToPath(new URL("..", import.meta.url))
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href)

const { fixChatBody } = await imp("src/schema-fix.mjs")
const { computeUsage } = await imp("src/usage.mjs")
const { rewriteChatBody, createChatFetch } = await imp("src/chat.mjs")
const { runDailyTasks, TASK_PATHS } = await imp("src/tasks.mjs")

const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const fix = (body) => JSON.parse(fixChatBody(JSON.stringify(body)).text)
const tool = (name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } })

// ═══════════ R15-1：tools 为空时 "required" 必须删（网关 400） ═══════════
test("R15-1 空 tools 数组 + tool_choice:required → 两者都删（required 无工具必 400）", () => {
  const b = fix({ messages: [], tools: [], tool_choice: "required" })
  assert.equal(b.tools, undefined)
  assert.equal(b.tool_choice, undefined)
})

test("R15-1 工具全被丢弃(name 空) + required → 两者都删", () => {
  const b = fix({ messages: [], tools: [{ type: "function", function: { name: "" } }], tool_choice: "required" })
  assert.equal(b.tools, undefined)
  assert.equal(b.tool_choice, undefined)
})

test("R15-1 空 tools + none/auto → 保留（语义自洽，不误删）", () => {
  for (const v of ["none", "auto"]) {
    const b = fix({ messages: [], tools: [], tool_choice: v })
    assert.equal(b.tool_choice, v)
  }
})

test("R15-1 完全没有 tools 字段 + required → 删；none 保留", () => {
  assert.equal(fix({ messages: [], tool_choice: "required" }).tool_choice, undefined)
  assert.equal(fix({ messages: [], tool_choice: "none" }).tool_choice, "none")
})

test("R15-1 有工具时 required 原样保留（不误删）", () => {
  const b = fix({ messages: [], tools: [tool("ok")], tool_choice: "required" })
  assert.equal(b.tool_choice, "required")
  assert.equal(b.tools.length, 1)
})

// ═══════════ R15-2：扁平 tool_choice 与 fixTool 同口径 ═══════════
test("R15-2 扁平 tool_choice 指向中文工具 → 名字同步成编码形式（不再透传原名）", () => {
  const b = fix({ messages: [], tools: [tool("查询天气")], tool_choice: { type: "function", name: "查询天气" } })
  const enc = b.tools[0].function.name
  assert.match(enc, /^_u67e5__u8be2__u5929__u6c14_$/)
  assert.equal(b.tool_choice.name, enc)
  assert.equal(b.tool_choice.function, undefined, "扁平形式不得被改写成嵌套形式")
})

test("R15-2 扁平 tool_choice 指向不存在的工具 → 删", () => {
  const b = fix({ messages: [], tools: [tool("ok")], tool_choice: { type: "function", name: "ghost" } })
  assert.equal(b.tool_choice, undefined)
})

test("R15-2 嵌套 tool_choice 命中 → 同步；不命中 → 删（0.3.26 行为不变）", () => {
  const hit = fix({ messages: [], tools: [tool("get.weather")], tool_choice: { type: "function", function: { name: "get.weather" } } })
  assert.equal(hit.tool_choice.function.name, "get_weather")
  const miss = fix({ messages: [], tools: [tool("ok")], tool_choice: { type: "function", function: { name: "ghost" } } })
  assert.equal(miss.tool_choice, undefined)
})

// ═══════════ R15-3：emoji 不拆代理对 ═══════════
test("R15-3 emoji 工具名整码位编码，无代理对残留", () => {
  const b = fix({ messages: [], tools: [tool("😀天气")], tool_choice: { type: "function", function: { name: "😀天气" } } })
  const name = b.tools[0].function.name
  assert.equal(name, "_u1f600__u5929__u6c14_")
  assert.doesNotMatch(name, /_ud83d_|_ude00_/, "代理对不得被拆成两个码元")
  assert.match(name, /^[A-Za-z0-9_-]{1,64}$/)
  assert.equal(b.tool_choice.function.name, name)
})

test("R15-3 两个不同 emoji 名不碰撞（都不被丢）", () => {
  const b = fix({ messages: [], tools: [tool("😀a"), tool("😁a")] })
  assert.equal(b.tools.length, 2)
  assert.notEqual(b.tools[0].function.name, b.tools[1].function.name)
})

// ═══════════ R15-4：usage 负数 / 倒挂 ═══════════
test("R15-4 分池负数 → 额度未知，不编造「剩余 5 积分」", () => {
  const u = computeUsage({ subscription: [{ product: "dumate", status: "active", totalPoints: -5, usedPoints: -10 }] })
  assert.equal(u.windows[0].used, undefined)
  assert.equal(u.windows[0].display, "额度未知")
  assert.equal(u.note, "额度未知")
})

test("R15-4 顶层负数 → 额度未知（0.3.22 既有行为不得回退）", () => {
  const u = computeUsage({ totalPoints: -5, usedPoints: -10 })
  assert.equal(u.note, "额度未知")
})

test("R15-4 used>total（超额消耗）→ 100%，remaining 0，不出现负余额", () => {
  const u = computeUsage({ totalPoints: 10, usedPoints: 20 })
  assert.equal(u.windows[0].used, 100)
  assert.equal(u.windows[0].amount, 0)
  assert.equal(u.note, "剩余 0 积分")
})

test("R15-4 usedPct 边界：0/0 与正常值（负 used 被上游闸挡住，不靠下界夹）", () => {
  // 负 used 进不了权威路径：顶层 topUsed>=0、分池 usable>=0 两道闸已挡（上面两条测）。
  // 因此 usedPct 里不需要 Math.max(0,...) 死分支——变异测试已证实删掉它全量仍绿，
  // 这里只钉住真正可达的 0/0 与正常值边界，避免给出「下界被测试覆盖」的假象。
  const zero = computeUsage({ totalPoints: 0, usedPoints: 0 })
  assert.equal(zero.windows[0].used, 100)
  assert.equal(zero.note, "剩余 0 积分")
  const normal = computeUsage({ totalPoints: 100, usedPoints: 25 })
  assert.equal(normal.windows[0].used, 25)
  assert.equal(normal.note, "剩余 75 积分")
})

test("R15-4 一个合法池 + 一个负数池 → 不求和（宁可未知不虚报）", () => {
  const u = computeUsage({
    subscription: [
      { product: "dumate", status: "active", totalPoints: 100, usedPoints: 10 },
      { product: "dumate", status: "active", totalPoints: -1, usedPoints: 0 },
    ],
  })
  assert.equal(u.note, "额度未知")
})

// ═══════════ R15-5：200 信封字符串业务码映射 ═══════════
const envelope = (payload, headers = {}) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json", ...headers } })

let callSeq = 0
const callOnce = async (makeResponse, extra = {}) => {
  // 每个用例独立账号：避免前一个 429 的 Retry-After=17 通过共享闸门拖慢后一个用例。
  const accountId = `acct-r15-${++callSeq}`
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-r15",
    accountId,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: accountId }),
    // 401 会触发 token 刷新重试：每次必须给全新的 Response（body 只能读一次）。
    fetchImpl: async () => (typeof makeResponse === "function" ? makeResponse() : makeResponse),
    ...extra,
  })
  return fetchFn(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [], stream: true }) })
}

test("R15-5 信封 code=rate_limit → 429 kept + Retry-After 透传（不再 502）", async () => {
  const r = await callOnce(() => envelope({ error: { message: "quota", code: "rate_limit" } }, { "retry-after": "17" }))
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(r.headers.get("retry-after"), "17")
  assert.match(await r.text(), /限流/)
})

test("R15-5 信封 code=sign_in_required → 401 expired", async () => {
  const r = await callOnce(() => envelope({ error: { message: "请重新登录", code: "sign_in_required" } }))
  assert.equal(r.status, 401)
  assert.equal(r.headers.get("x-magpie-sign-in"), "expired")
})

test("R15-5 信封 code=invalid_request → 400；model_not_found → 404", async () => {
  const b = await callOnce(() => envelope({ error: { message: "bad", code: "invalid_request" } }))
  assert.equal(b.status, 400)
  const m = await callOnce(() => envelope({ error: { message: "no model", code: "model_not_found" } }))
  assert.equal(m.status, 404)
})

test("R15-5 未知字符串码 → 502 kept（不瞎猜成 401 杀账号）", async () => {
  const r = await callOnce(() => envelope({ error: { message: "model requires premium token", code: "premium_required" } }))
  assert.equal(r.status, 502)
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
})

test("R15-5 数字 status 优先于码表（不覆盖上游明确状态）", async () => {
  const r = await callOnce(() => envelope({ error: { message: "x", status: 429, code: "something_else" } }))
  assert.equal(r.status, 429)
})

// ═══════════ R15-6：SSE 空 data 行不算正文 ═══════════
test("R15-6 上游只反复发空 data 行 → 仍按无正文超时断开（看门狗不被空行续期）", async () => {
  const enc = new TextEncoder()
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-r15",
    accountId: "acct-empty",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-empty" }),
    fetchImpl: async () => new Response(
      new ReadableStream({
        start(ctrl) {
          const t = setInterval(() => { try { ctrl.enqueue(enc.encode("data:\r\n")) } catch { clearInterval(t) } }, 30)
          setTimeout(() => { clearInterval(t); try { ctrl.close() } catch {} }, 700)
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ),
  })
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [], stream: true }) })
  const text = await r.text()
  assert.match(text, /upstream_timeout/)
  assert.ok(Date.now() - t0 < 1000, `空闲超时应约 200ms 触发，实际 ${Date.now() - t0}ms`)
})

test("R15-6 真实 data 持续到达 → 不误判超时（续期仍然有效）", async () => {
  const enc = new TextEncoder()
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-r15",
    accountId: "acct-live",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-live" }),
    fetchImpl: async () => new Response(
      new ReadableStream({
        start(ctrl) {
          let n = 0
          const t = setInterval(() => {
            n += 1
            try {
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\n`))
            } catch { clearInterval(t) }
            if (n >= 8) { clearInterval(t); try { ctrl.close() } catch {} }
          }, 60)
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ),
  })
  const r = await fetchFn(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [], stream: true }) })
  const text = await r.text()
  assert.doesNotMatch(text, /upstream_timeout/, "真实正文必须持续续期看门狗")
  assert.match(text, /"content":"x"/)
})

// ═══════════ R15-6b：stream 非布尔 truthy 也补 include_usage ═══════════
test('R15-6b stream:"true" / stream:1 也补 include_usage（上游按 truthy 开流）', async () => {
  for (const v of ["true", 1]) {
    const out = await rewriteChatBody(JSON.stringify({ model: "m", messages: [], stream: v }))
    assert.equal(JSON.parse(out.text).stream_options?.include_usage, true, `stream=${JSON.stringify(v)} 漏补`)
  }
})

test("R15-6b stream:false / 缺省 → 不硬塞 stream_options", async () => {
  for (const v of [false, undefined]) {
    const out = await rewriteChatBody(JSON.stringify({ model: "m", messages: [], stream: v }))
    assert.equal(JSON.parse(out.text).stream_options, undefined)
  }
})

// ═══════════ R15-7：tasks 预算落盘失败必须停手 ═══════════
test("R15-7 预算落盘失败 → 零请求、不扣额、报 failed", { timeout: 10000 }, async () => {
  // 让 homedir() 下的 .cache 是「文件」而不是目录：writeJson 的 mkdirSync 必失败返回 false。
  const brokenHome = mkdtempSync(join(tmpdir(), "dumate-r15-home-"))
  writeFileSync(join(brokenHome, ".cache"), "not a dir")
  const oldProfile = process.env.USERPROFILE
  const oldHome = process.env.HOME
  process.env.USERPROFILE = brokenHome
  process.env.HOME = brokenHome
  let sends = 0
  try {
    const api = {
      post: async (path) => {
        if (path === TASK_PATHS.tasks) {
          return { groups: [{ tasks: [{ task_id: 901, task_type: "QUERY_INPUT", repeat_count: 1, completed_count: 0, query: "你好" }] }] }
        }
        return {}
      },
    }
    const r = await runDailyTasks({
      api,
      creds: { uid: `r15-broken-${Date.now()}` },
      fetchImpl: async () => { sends += 1; return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }) },
      tokenManager: { getBearer: async () => "tok" },
      deviceId: "dev",
    })
    assert.equal(sends, 0, "预算没能落盘就不许发提问")
    assert.equal(r.queried, 0)
    assert.equal(r.failed, 1)
    assert.match(r.notes.join("|"), /落盘失败/)
  } finally {
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
  }
})

// ═══════════ R15-8：restore --uid 解析收口 ═══════════
const CLI = join(REPO, "scripts", "cli.mjs")

function seedHome(backups) {
  const home = mkdtempSync(join(tmpdir(), "dumate-r15-cli-"))
  const cache = join(home, ".cache", "magpie")
  mkdirSync(cache, { recursive: true })
  for (const b of backups) writeFileSync(join(cache, `dumate-auth-${b.uid}.json`), JSON.stringify(b))
  const magpieHome = join(home, "magpie-home")
  mkdirSync(magpieHome, { recursive: true })
  return { home, magpieHome }
}

function runCli(home, magpieHome, args) {
  const env = { ...process.env, USERPROFILE: home, HOME: home, MAGPIE_HOME: magpieHome }
  delete env.MAGPIE_DUMATE_GATE_DIR
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" })
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` }
}

test("R15-8 --uid 后紧跟另一个选项 → 报缺值，不把 --force 当 uid", () => {
  const { home, magpieHome } = seedHome([{ uid: "u1", cookieHeader: "c1" }, { uid: "u2", cookieHeader: "c2" }])
  const r = runCli(home, magpieHome, ["restore", "--uid", "--force"])
  assert.equal(r.code, 1)
  assert.match(r.out, /缺少值/)
})

test("R15-8 两种写法冲突 → 报错退出，不静默挑一个", () => {
  const { home, magpieHome } = seedHome([{ uid: "u1", cookieHeader: "c1" }, { uid: "u2", cookieHeader: "c2" }])
  const r = runCli(home, magpieHome, ["restore", "--uid", "u1", "--uid=u2"])
  assert.equal(r.code, 1)
  assert.match(r.out, /冲突/)
})

test("R15-8 两种写法一致 → 正常只恢复该账号", () => {
  const { home, magpieHome } = seedHome([{ uid: "u1", cookieHeader: "c1" }, { uid: "u2", cookieHeader: "c2" }])
  const r = runCli(home, magpieHome, ["restore", "--uid", "u1", "--uid=u1"])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /uid=u1/)
  assert.doesNotMatch(r.out, /uid=u2/)
})
