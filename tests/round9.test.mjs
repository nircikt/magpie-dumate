// tests/round9.test.mjs —— 第九轮全面自检回归
// R9-1..3  chat U2：读 body 后重建 Response 必须删压缩头/长度头
// R9-4..8  schema-fix：组合键强注 type / __proto__ 参数被吞 / tool_choice 不同步与误删
// R9-9..11 cookie 引号值往返、mergeSetCookies 重名残留
// Round 9 regression and compatibility guard.
// R9-13    checkin 吞掉部分成功的抽奖结果与中奖文案
// R9-14    tasks e.bizCode 死分支（时间窗外任务白占额度）
// R9-15    draw remaining_draws:null 被当 0 提前停抽
// R9-16..17 models __proto__ id 污染目录 / limit 接受布尔数组
// R9-18    device 落盘失败后设备 ID 每进程都变
// R9-19    inlineLocalRefs 原型名 $ref 与 JSON Pointer 转义
// R9-20    rewriteChatBody 字符串 max_tokens 被覆盖放大
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-r9-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "0"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "0"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "0"
// 隔离 homedir：tasks 状态文件 / device 落盘都走 homedir()，不能碰真实缓存
const homeDir = mkdtempSync(join(tmpdir(), "dum-home-r9-"))
process.env.USERPROFILE = homeDir
process.env.HOME = homeDir

import test, { after } from "node:test"
import assert from "node:assert/strict"

after(() => {
  rmSync(gateDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

const { createChatFetch, _internal } = await import("../src/chat.mjs")
const { fixJsonSchema, fixChatBody, inlineLocalRefs } = await import("../src/schema-fix.mjs")
const { buildCookieHeader, parseCookieHeader, extractCsrfToken } = await import("../src/cookie.mjs")
const { mergeSetCookies, createConsoleApi } = await import("../src/console-api.mjs")
const { computeUsage } = await import("../src/usage.mjs")
const { createCheckin } = await import("../src/checkin.mjs")
const { runDailyTasks, TASK_PATHS } = await import("../src/tasks.mjs")
const { drawLoop } = await import("../src/draw.mjs")
const { loadModels, liveEntryOf } = await import("../src/models.mjs")
const { getVirtualDeviceId } = await import("../src/device.mjs")

const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const chatBody = JSON.stringify({ model: "kimi-k3", messages: [{ role: "user", content: "hi" }] })
function mkChat(fetchImpl, account = "acct-r9") {
  return createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1", accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl,
  })
}

test("R9-1 200 JSON rebuild must strip content-encoding/content-length", async () => {
  const payload = JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] })
  const upstream = new Response(payload, { status: 200, headers: {
    "content-type": "application/json", "content-encoding": "gzip", "content-length": "7" } })
  const res = await mkChat(async () => upstream, "acct-r9-json")(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(res.headers.get("content-length"), null)
  assert.equal(await res.text(), payload)
})

test("R9-2 200 non-JSON rebuild must strip compression headers too", async () => {
  const upstream = new Response("not json at all", { status: 200, headers: {
    "content-type": "text/plain", "content-encoding": "br", "content-length": "3" } })
  const res = await mkChat(async () => upstream, "acct-r9-text")(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(res.headers.get("content-encoding"), null)
  assert.equal(res.headers.get("content-length"), null)
  assert.equal(await res.text(), "not json at all")
})

test("R9-3 SSE wrapper must strip content-encoding/content-length", async () => {
  const src = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n')); c.close() } })
  const upstream = new Response(src, { status: 200, headers: {
    "content-type": "text/event-stream", "content-encoding": "gzip", "content-length": "5" } })
  const wrapped = _internal.withBodyIdleTimeout(upstream, 5_000)
  assert.equal(wrapped.headers.get("content-encoding"), null)
  assert.equal(wrapped.headers.get("content-length"), null)
})

// Round 9 regression and compatibility guard.
test("R9-4 anyOf[number,null] must not be forced to an unsatisfiable type:string", () => {
  const r = fixJsonSchema({ anyOf: [{ type: "number" }, { type: "null" }] })
  assert.notEqual(r.type, "string", "type:string contradicts anyOf[number,null] -> unsatisfiable schema")
  assert.equal(r.anyOf.length, 2)
})

test("R9-5 oneOf[string,number] must keep both branches reachable", () => {
  const r = fixJsonSchema({ oneOf: [{ type: "string" }, { type: "number" }] })
  assert.notEqual(r.type, "string", "top-level type:string kills the number branch of the union")
  assert.equal(r.oneOf.length, 2)
  assert.equal(r.oneOf[1].type, "number")
})

test("R9-6 __proto__ parameter name must survive as an own property", () => {
  const body = JSON.parse('{"tools":[{"type":"function","function":{"name":"t","parameters":{"type":"object","properties":{"__proto__":{"type":"string"},"ok":{"type":"string"}},"required":["__proto__","ok"]}}}]}')
  const out = JSON.parse(fixChatBody(JSON.stringify(body)).text)
  const props = out.tools[0].function.parameters.properties
  assert.ok(Object.hasOwn(props, "__proto__"), "__proto__ param silently dropped by assignment semantics")
  assert.deepEqual(Object.keys(props).sort(), ["__proto__", "ok"])
  assert.equal(Object.getPrototypeOf(props), Object.prototype, "props prototype must not be polluted")
})

test("R9-7 tool_choice name must follow tool name normalisation", () => {
  const body = { tools: [{ type: "function", function: { name: "get.weather", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: "get.weather" } } }
  const out = JSON.parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal(out.tools[0].function.name, "get_weather")
  assert.equal(out.tool_choice.function.name, "get_weather", "tool_choice still points at a name that no longer exists")
})

test("R9-8 tool_choice must survive when a duplicate-named tool was dropped but one is kept", () => {
  const mk = () => ({ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } })
  const body = { tools: [mk(), mk()], tool_choice: { type: "function", function: { name: "read" } } }
  const out = JSON.parse(fixChatBody(JSON.stringify(body)).text)
  assert.equal(out.tools.length, 1)
  assert.ok(out.tool_choice, "forced tool_choice silently downgraded to auto although the tool exists")
  assert.equal(out.tool_choice.function.name, "read")
})

// ── cookie / console-api ──────────────────────────────────────────────────
test("R9-9 parseCookieHeader must round-trip quoted values containing semicolons", () => {
  const cookies = [{ name: "bce-user-info", value: "a;b=c" }, { name: "BDUSS", value: "xyz" }]
  const header = buildCookieHeader(cookies)
  const back = parseCookieHeader(header)
  assert.deepEqual(back, [{ name: "bce-user-info", value: "a;b=c" }, { name: "BDUSS", value: "xyz" }])
})

test("R9-10 extractCsrfToken after round-trip must equal the original value", () => {
  const header = buildCookieHeader([{ name: "bce-user-info", value: "tok;part=2" }])
  assert.equal(extractCsrfToken(parseCookieHeader(header)), "tok;part=2")
})

test("R9-11 mergeSetCookies must not leave a stale earlier duplicate", () => {
  const merged = mergeSetCookies("a=1; a=2; b=3", ["a=9"])
  assert.equal(merged, "a=9; b=3", "server reads the first a=1 -> rotation silently lost")
})

// ── usage ─────────────────────────────────────────────────────────────────
test("R9-12 pooled totalPoints:null must not be reported as 100% used", () => {
  const u = computeUsage({ incremental: [{ product: "dumate", status: "active", totalPoints: null, usedPoints: null }] })
  const w = (u.windows ?? [])[0]
  assert.notEqual(w?.used, 100, "unknown quota misreported as exhausted -> account routed last")
})

// ── checkin ───────────────────────────────────────────────────────────────
test("R9-13 checkin must report prizes won before a later draw failure", async () => {
  let n = 0
  const fetchImpl = async () => {
    n += 1
    if (n === 1) return new Response(JSON.stringify({ code: 0, result: { prize_type: "PHYSICAL", prize_name: "MacBook Air", remaining_draws: 1 } }), { status: 200, headers: { "content-type": "application/json" } })
    throw new Error("network down")
  }
  const api = {
    get: async (p) => String(p).includes("/draw/status") ? { remaining_draws: 2 } : { totalPoints: 100, claimedToday: true },
    post: async () => ({}),
  }
  const checkin = createCheckin({
    credsOf: () => ({ cookieHeader: "c", uid: "u9", csrftoken: "t", bceAccountId: "u9" }),
    consoleApiFor: () => api,
    deviceIdFor: async () => "dev-1", deviceId: "dev-1",
    option: (k) => (k === "auto_tasks" ? false : undefined),
    fetchImpl, tokenManager: { getBearer: async () => "b" },
  })
  const r = await checkin(async () => ({ access: "cookie:c" }))
  assert.match(r.message, /MacBook Air/, "won prize swallowed by the error branch")
  assert.match(r.message, /客户端/, "physical-prize claim instructions lost")
})

// ── tasks ─────────────────────────────────────────────────────────────────
test("R9-14 out-of-window task (code 1000) must refund the daily complete budget", async () => {
  const task = (id) => ({ task_id: id, task_type: "PC_PUSH", repeat_count: 1, completed_count: 0, display_terminal: ["pc"], reward_points: id === 101 ? 20 : 10 })
  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u.includes(TASK_PATHS.tasks)) return new Response(JSON.stringify({ code: 0, result: { groups: [{ tasks: [task(101), task(102)] }] } }), { status: 200, headers: { "content-type": "application/json" } })
    const bodyText = typeof init?.body === "string" ? init.body : ""
    if (bodyText.includes('"task_id":101')) return new Response(JSON.stringify({ code: 1000, message: "不在当前时间窗" }), { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ code: 0, result: { reward_points: 10, reward_count: 0 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const api = createConsoleApi({ cookieHeader: "c", csrftoken: "t", deviceId: "d", fetchImpl })
  const s = await runDailyTasks({ api, fetchImpl, creds: { uid: "r9tasks", cookieHeader: "c" }, tokenManager: { getBearer: async () => "b" }, deviceId: "d", maxComplete: 1 })
  assert.equal(s.failed, 0, "code 1000 counted as a failure (e.bizCode is never set anywhere)")
  assert.ok(s.skipped >= 1)
  assert.equal(s.completed, 1, "budget was consumed by the out-of-window task, so the real task never ran")
})

// ── draw ──────────────────────────────────────────────────────────────────
test("R9-15 remaining_draws:null must not stop the draw loop early", async () => {
  let n = 0
  const fetchImpl = async () => {
    n += 1
    return new Response(JSON.stringify({ code: 0, result: { prize_type: "POINTS", prize_name: "300积分", remaining_draws: null } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const api = { get: async () => ({ remaining_draws: 5 }) }
  const r = await drawLoop({ api, fetchImpl, creds: { cookieHeader: "c", csrftoken: "t" }, deviceId: "d" })
  assert.ok(r.draws > 1, `Number(null)===0 treated as exhausted; stopped after ${r.draws} draw(s)`)
  assert.equal(r.error, undefined)
})

// ── models ────────────────────────────────────────────────────────────────
test("R9-16 live catalog must not be polluted by a __proto__ model id", async () => {
  const rows = [
    { id: "__proto__", limit: { input: 1000, output: 100 }, modalities: { input: ["text"] } },
    { id: "ok-model", limit: { input: 1000, output: 100 }, modalities: { input: ["text"] } },
  ]
  const cat = await loadModels({ bearer: "b", deviceId: "d", accountId: "a",
    fetchImpl: async () => new Response(JSON.stringify({ data: rows }), { status: 200, headers: { "content-type": "application/json" } }) })
  assert.equal(Object.getPrototypeOf(cat), Object.prototype, "catalog prototype polluted by upstream id")
  assert.ok(Object.keys(cat).includes("ok-model"))
  assert.equal(cat.name, undefined, "arbitrary key lookup leaks through the prototype chain")
})

test("R9-17 liveEntryOf must reject boolean/array limits", () => {
  const row = { id: "m1", limit: { input: true, output: ["128000"] }, modalities: { input: ["text"] } }
  assert.equal(liveEntryOf(row), null, "Number(true)===1 / Number(['128000'])===128000 accepted as real limits")
})

// ── device ────────────────────────────────────────────────────────────────
test("R9-18 unwritable persist file must still yield a stable virtual device id", async () => {
  const blocker = join(homeDir, "not-a-dir")
  writeFileSync(blocker, "x", "utf8")
  const file = join(blocker, "device.json") // 父路径是普通文件 -> 落盘必失败
  const a = await getVirtualDeviceId("uid-r9", { persistFile: file })
  const b = await getVirtualDeviceId("uid-r9", { persistFile: file })
  assert.equal(a.id, b.id, "device id changes on every process when the cache dir is unwritable")
})

// ── inlineLocalRefs ───────────────────────────────────────────────────────
// 注：原型名 $ref（#/$defs/__proto__）经核实无可观测行为差异 —— Object.prototype 没有
// 可枚举自有属性，命中与未命中都得到 {}。已加 Object.hasOwn 守卫做加固，但不算 bug、不设断言。
test("R9-19 JSON Pointer escapes in $ref must be decoded", () => {
  const schema = { $defs: { "a/b": { type: "string" } }, properties: { p: { $ref: "#/$defs/a~1b" } } }
  const out = inlineLocalRefs(schema)
  assert.equal(out.properties.p.type, "string", "escaped def name not resolved -> parameter degraded")
})

// ── rewriteChatBody ───────────────────────────────────────────────────────
test("R9-20 numeric-string max_tokens must not be overridden upward", async () => {
  const { rewriteChatBody } = await import("../src/chat.mjs")
  const body = JSON.stringify({ model: "kimi-k3", max_tokens: "100", messages: [{ role: "user", content: "hi" }] })
  const r = await rewriteChatBody(body, {})
  const out = JSON.parse(r.text)
  assert.ok(Number(out.max_tokens) <= 100, `caller asked for 100 but got ${out.max_tokens}`)
})
