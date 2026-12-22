// tests/chat-cov.test.mjs —— 覆盖率驱动只读审计：把 chat.mjs / console-api.mjs 的精确未覆盖行
// 驱动起来，并在驱动中暴露真实缺陷。全部 fake fetch，无真实网络；仓库零写入。
// 环境变量在模块加载时读取 → 先设再 dynamic import。每个 test 带 { timeout: 10000 }。
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, readFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { execFileSync, spawn } from "node:child_process"
import test, { after } from "node:test"
import assert from "node:assert/strict"

const REPO = fileURLToPath(new URL("..", import.meta.url))
const NODE = process.execPath
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const enc = new TextEncoder()

// home 隔离 + 主闸门目录 + 小时间常量（先设再 import）
const home = mkdtempSync(join(tmpdir(), "cov-chat-home-"))
process.env.USERPROFILE = home
process.env.HOME = home
const gateDir = mkdtempSync(join(tmpdir(), "cov-chat-gate-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "60"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "150"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "500"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "200"
process.env.MAGPIE_DUMATE_IMAGE_TIMEOUT_MS = "400"
process.env.MAGPIE_DUMATE_ERROR_BODY_MS = "300"

const chat = await import(pathToFileURL(join(REPO, "src/chat.mjs")).href)
const consoleApi = await import(pathToFileURL(join(REPO, "src/console-api.mjs")).href)
const { createChatFetch, rewriteChatBody, inlineRemoteImage, _throttleState, _gatePaths, _internal } = chat

let n = 0
const uid = (p) => `${p}-${++n}`
const body = JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }] })

function mk(mod, account, fetchImpl, extra = {}) {
  return mod.createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1", accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl, ...extra,
  })
}
const okFetch = async () => new Response("{}", { status: 200 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

after(() => {
  try { execFileSync("icacls", [gateDir, "/reset", "/T"], { encoding: "utf8" }) } catch {}
  for (const d of [home, gateDir]) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
})

// ───────────────────────── chat.mjs 覆盖 ─────────────────────────

test("withBodyIdleTimeout：源流中途 error → pull catch 干净收尾 (139-144)", { timeout: 10000 }, async () => {
  const src = new ReadableStream({
    start(c) { c.enqueue(enc.encode("data: x\n\n")); setTimeout(() => c.error(new Error("reset")), 20) },
  })
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const wrapped = _internal.withBodyIdleTimeout(res, 5000)
  const text = await wrapped.text()
  assert.match(text, /data: x/)
})

test("abortableSleep：等待间隔期间取消 → onAbort 立即 reject (194-196)", { timeout: 10000 }, async () => {
  const acct = uid("abort-sleep")
  // 预置一个大间隔的闸门，确保第二个请求一定落在 abortableSleep(wait) 里
  globalThis.__magpieDumateGates.set(acct, { tail: Promise.resolve(), lastStart: Date.now(), interval: 5000, okStreak: 0, updatedAt: Date.now() })
  const ctl = new AbortController()
  const p = mk(chat, acct, okFetch)(CHAT_URL, { method: "POST", body, signal: ctl.signal })
  setTimeout(() => ctl.abort(), 60)
  const r = await p
  assert.equal(r.status, 499)
})

test("writeSharedGate：状态路径是目录 → rename EPERM 瞬态重试后回退 (249-256)", { timeout: 10000 }, async () => {
  const acct = uid("state-dir")
  const { state } = _gatePaths(acct)
  mkdirSync(state, { recursive: true }) // 状态文件路径被目录占据
  const r = await mk(chat, acct, okFetch)(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 200) // 写失败退回进程内闸门，不影响请求
})

test("acquireFileLock/writeSharedGate：deny-write 闸门目录 → 瞬态重试+回退 (320-327,249-256)", { timeout: 10000, skip: process.platform !== "win32" }, async () => {
  const acct = uid("aclw")
  execFileSync("icacls", [gateDir, "/deny", "*S-1-1-0:(OI)(CI)(WD,AD)"], { encoding: "utf8" })
  try {
    const r = await mk(chat, acct, okFetch)(CHAT_URL, { method: "POST", body })
    assert.equal(r.status, 200)
  } finally { execFileSync("icacls", [gateDir, "/reset", "/T"], { encoding: "utf8" }) }
})

test("release：deny-read 闸门目录读锁 EPERM → 瞬态重试后放弃 (303-308)", { timeout: 10000, skip: process.platform !== "win32" }, async () => {
  const acct = uid("aclr")
  execFileSync("icacls", [gateDir, "/deny", "*S-1-1-0:(OI)(CI)(RD)"], { encoding: "utf8" })
  try {
    const r = await mk(chat, acct, okFetch)(CHAT_URL, { method: "POST", body })
    assert.equal(r.status, 200)
  } finally { execFileSync("icacls", [gateDir, "/reset", "/T"], { encoding: "utf8" }) }
})

test("lockIsStale：mtime 超龄自愈 / 死 PID / 非法 PID (260-276)", { timeout: 10000 }, async () => {
  // mtime 超龄（PID 活着也判死）
  const a1 = uid("stale-mtime")
  const p1 = _gatePaths(a1)
  writeFileSync(p1.lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "o" }))
  const old = new Date(Date.now() - 10000); utimesSync(p1.lock, old, old)
  assert.equal((await mk(chat, a1, okFetch)(CHAT_URL, { method: "POST", body })).status, 200)
  // 死 PID（ESRCH）
  const a2 = uid("stale-deadpid")
  writeFileSync(_gatePaths(a2).lock, JSON.stringify({ pid: 999999999, at: Date.now(), token: "o" }))
  assert.equal((await mk(chat, a2, okFetch)(CHAT_URL, { method: "POST", body })).status, 200)
  // 非法 PID
  const a3 = uid("stale-badpid")
  writeFileSync(_gatePaths(a3).lock, JSON.stringify({ pid: "abc", at: Date.now(), token: "o" }))
  assert.equal((await mk(chat, a3, okFetch)(CHAT_URL, { method: "POST", body })).status, 200)
})

test("acquireFileLock：活 PID 新鲜锁阻塞，删锁后放行 (312-318)", { timeout: 10000 }, async () => {
  const acct = uid("live-lock")
  const { lock } = _gatePaths(acct)
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }))
  let started = 0
  const p = mk(chat, acct, async () => { started = Date.now(); return new Response("{}", { status: 200 }) })(CHAT_URL, { method: "POST", body })
  const t0 = Date.now()
  setTimeout(() => { try { rmSync(lock, { force: true }) } catch {} }, 120)
  await p
  assert.ok(started - t0 >= 100, `活锁没挡住：${started - t0}ms`)
})

test("reserveStart：共享 updatedAt 更旧但 interval 更大 → 取大 interval (343-344)", { timeout: 10000 }, async () => {
  const acct = uid("reserve-elseif")
  const g = globalThis.__magpieDumateGates.get(acct) ?? (() => { const x = { tail: Promise.resolve(), lastStart: 0, interval: 60, okStreak: 0, updatedAt: 0 }; globalThis.__magpieDumateGates.set(acct, x); return x })()
  g.lastStart = Date.now() - 10000; g.updatedAt = Date.now(); g.interval = 60
  writeFileSync(_gatePaths(acct).state, JSON.stringify({ lastStart: 1, interval: 5000, okStreak: 0, updatedAt: 1 }))
  const r = await mk(chat, acct, okFetch)(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 200)
  assert.ok(_throttleState().perKey[acct].interval >= 5000)
})

test("persistGate：共享更新更晚 → 采纳其退避；更旧 → 不得覆盖本地回落 (374-379)", { timeout: 10000 }, async () => {
  const a1 = uid("persist-newer")
  await mk(chat, a1, async () => {
    writeFileSync(_gatePaths(a1).state, JSON.stringify({ lastStart: Date.now(), interval: 9000, okStreak: 0, updatedAt: Date.now() + 5000 }))
    return new Response("{}", { status: 200 })
  })(CHAT_URL, { method: "POST", body })
  assert.equal(_throttleState().perKey[a1].interval, 9000)
  // 原来这里钉的是「更旧但更大 → 取大」，那条期望本身是缺陷 4 的成因：
  // reserveStart 写入的旧 interval 会把刚减半的退避覆盖回去，退避只升不降。
  // updatedAt 更旧 = 本地知识更新，不得用它抬高本地退避。
  const a2 = uid("persist-older-bigger")
  await mk(chat, a2, async () => {
    writeFileSync(_gatePaths(a2).state, JSON.stringify({ lastStart: 1, interval: 7000, okStreak: 0, updatedAt: 1 }))
    return new Response("{}", { status: 200 })
  })(CHAT_URL, { method: "POST", body })
  assert.ok(_throttleState().perKey[a2].interval < 7000,
    `远古共享态（updatedAt=1）把本地退避抬到 7000：${_throttleState().perKey[a2].interval}`)
})

test("retryAfterMs：HTTP-date 形式 Retry-After 折算退避 (393-394)", { timeout: 10000 }, async () => {
  const acct = uid("retry-date")
  const fn = mk(chat, acct, async () => new Response("rate", { status: 429, headers: { "retry-after": new Date(Date.now() + 5000).toUTCString() } }))
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 429)
  assert.ok(_throttleState().perKey[acct].interval >= 1200, `date 退避未生效：${_throttleState().perKey[acct].interval}`)
})

test("缺陷4：连续 3 次成功的退避减半被 persistGate 旧 interval 覆盖回退（回落永久失效）(420-422,378-379)", { timeout: 10000 }, async () => {
  const acct = uid("halve")
  let first = true
  const fn = mk(chat, acct, async () => {
    if (first) { first = false; return new Response("rate", { status: 429 }) }
    return new Response("{}", { status: 200 })
  })
  await fn(CHAT_URL, { method: "POST", body })
  const after429 = _throttleState().perKey[acct].interval
  assert.ok(after429 >= 150)
  for (let i = 0; i < 3; i++) await fn(CHAT_URL, { method: "POST", body })
  const after3 = _throttleState().perKey[acct].interval
  assert.ok(after3 < after429,
    `3 次成功后退避未回落（${after429} → ${after3}）：420-422 刚把 interval 减半，persistGate 的 else-if(378-379) 又用 reserveStart 写入的旧 interval 把它覆盖回去 → 退避只升不降，账号被长期困在 429 退避里。else-if 应仅在共享 updatedAt 更新时采纳，或减半后先刷新共享 updatedAt。`)
})

test("_gatePaths 导出可用 (444-445)", { timeout: 10000 }, () => {
  const p = _gatePaths("some-acct")
  assert.ok(p.state.endsWith(".json") && p.lock.endsWith(".lock"))
})

test("inlineRemoteImage：无 reader 回退 arrayBuffer (490-493)", { timeout: 10000 }, async () => {
  const fake = { ok: true, headers: new Headers({ "content-type": "image/png" }), body: null, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  const uri = await inlineRemoteImage("https://x/a.png", async () => fake)
  assert.match(uri, /^data:image\/png;base64,/)
  const empty = { ok: true, headers: new Headers({ "content-type": "image/png" }), body: null, arrayBuffer: async () => new Uint8Array(0).buffer }
  assert.equal(await inlineRemoteImage("https://x/e.png", async () => empty), null)
})

test("inlineRemoteImage：流式分块累计 + 超 10MiB 截断 (499-505)", { timeout: 10000 }, async () => {
  const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3, 4])); c.close() } })
  const res = new Response(stream, { status: 200, headers: { "content-type": "image/jpeg" } })
  const uri = await inlineRemoteImage("https://x/i.jpg", async () => res)
  assert.match(uri, /^data:image\/jpeg;base64,/)
  const big = new Uint8Array(11 * 1024 * 1024)
  const over = new Response(new ReadableStream({ start(c) { c.enqueue(big); c.close() } }), { status: 200, headers: { "content-type": "image/png" } })
  assert.equal(await inlineRemoteImage("https://x/big.png", async () => over), null)
})

test("rewriteChatBody：非法 JSON 原样返回 (523-524)", { timeout: 10000 }, async () => {
  const out = await rewriteChatBody("not json{")
  assert.equal(out.changed, false)
  assert.equal(out.text, "not json{")
})

test("rewriteChatBody：getOutputLimit 上限钳制 (532)", { timeout: 10000 }, async () => {
  const out = await rewriteChatBody(JSON.stringify({ model: "m", messages: [] }), { getOutputLimit: () => 1000 })
  assert.equal(JSON.parse(out.text).max_tokens, 1000)
})

test("rewriteChatBody：max_completion_tokens 钳制 (550-552)", { timeout: 10000 }, async () => {
  const out = await rewriteChatBody(JSON.stringify({ model: "m", messages: [], max_completion_tokens: 999999 }))
  assert.equal(JSON.parse(out.text).max_completion_tokens, 32768)
})

test("rewriteChatBody：stream 补 include_usage (557-559)", { timeout: 10000 }, async () => {
  const out = await rewriteChatBody(JSON.stringify({ model: "m", messages: [], stream: true }))
  assert.equal(JSON.parse(out.text).stream_options.include_usage, true)
})

test("rewriteChatBody：纯工具 assistant content:'' → null (566-568)", { timeout: 10000 }, async () => {
  const out = await rewriteChatBody(JSON.stringify({ model: "m", messages: [{ role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: "{}" } }] }] }))
  assert.equal(JSON.parse(out.text).messages[0].content, null)
})

test("rewriteChatBody：远程图片下载内联 (570-585)", { timeout: 10000 }, async () => {
  const b = JSON.stringify({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "https://x/a.png" } }] }] })
  const out = await rewriteChatBody(b, { allowRemoteImages: true, fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }) })
  assert.ok(out.changed)
  assert.match(JSON.parse(out.text).messages[0].content[1].image_url.url, /^data:image\/png;base64,/)
})

test("rewriteChatBody：图片下载失败 → 该 part 不改 (581)", { timeout: 10000 }, async () => {
  const b = JSON.stringify({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/a" } }] }] })
  const out = await rewriteChatBody(b, { fetchImpl: async () => new Response("hi", { status: 200, headers: { "content-type": "text/html" } }) })
  assert.match(JSON.parse(out.text).messages[0].content[0].image_url.url, /^https:/) // 非图片 → 内联失败 → URL 原样
})

test("normalizeJsonResponse：200 JSON 正文挂住 → 空闲超时 504 (687-688)", { timeout: 10000 }, async () => {
  const acct = uid("json-idle")
  const fn = mk(chat, acct, async () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } }))
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 504)
})

test("chatFetch：非法 URL / 非官方端点 → 400 (715-719)", { timeout: 10000 }, async () => {
  const fn = mk(chat, uid("url"), okFetch)
  assert.equal((await fn("::::", { method: "POST", body })).status, 400)
  assert.equal((await fn("https://evil.com/x", { method: "POST", body })).status, 400)
  assert.equal((await fn("https://dumate-svc.baidu.com/wrong/path", { method: "POST", body })).status, 400)
})

test("chatFetch：getCreds 抛错 502 / 未登录 401 (726-730)", { timeout: 10000 }, async () => {
  const base = { tokenManager: { getBearer: async () => "b", invalidate() {} }, deviceId: "d", fetchImpl: okFetch }
  const throwFn = createChatFetch({ ...base, getCreds: async () => { throw new Error("disk") } })
  assert.equal((await throwFn(CHAT_URL, { method: "POST", body })).status, 502)
  const noCookie = createChatFetch({ ...base, getCreds: async () => ({}) })
  const r = await noCookie(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 401)
  assert.equal(r.headers.get("x-magpie-sign-in"), "expired")
})

test("chatFetch：deviceIdFor 成功/抛错 (734-735)", { timeout: 10000 }, async () => {
  let seen = null
  const cap = async (_u, init) => { seen = init.headers; return new Response("{}", { status: 200 }) }
  const okFn = mk(chat, uid("devok"), cap, { deviceIdFor: async () => "devX" })
  await okFn(CHAT_URL, { method: "POST", body })
  assert.equal(seen.get("x-dumate-device-id"), "devX")
  const badFn = mk(chat, uid("devbad"), cap, { deviceIdFor: async () => { throw new Error("x") } })
  await badFn(CHAT_URL, { method: "POST", body })
  assert.equal(seen.get("x-dumate-device-id"), null)
})

test("chatFetch：Request body 读取失败 → 400 (740-741)", { timeout: 10000 }, async () => {
  const req = new Request(CHAT_URL, { method: "POST", body: new ReadableStream({ start(c) { c.error(new Error("boom")) } }), duplex: "half" })
  const r = await mk(chat, uid("reqbody"), okFetch)(req)
  assert.equal(r.status, 400)
})

test("chatFetch：slimBody 布尔/getter 折叠重复 (756-761)", { timeout: 10000 }, async () => {
  const dup = { role: "system", content: "S".repeat(600) }
  const big = JSON.stringify({ model: "m", messages: [dup, { ...dup }, { role: "user", content: "hi" }] })
  let seen = null
  const cap = async (_u, init) => { seen = JSON.parse(init.body); return new Response("{}", { status: 200 }) }
  await mk(chat, uid("slim"), cap, { slimBody: true })(CHAT_URL, { method: "POST", body: big })
  assert.equal(seen.messages.length, 2)
  await mk(chat, uid("slimfn"), cap, { slimBody: () => true })(CHAT_URL, { method: "POST", body: big })
  assert.equal(seen.messages.length, 2)
})

test("chatFetch：fixChatBody 抛错时回退不炸请求 (768-769)", { timeout: 10000 }, async () => {
  const deep = "[".repeat(20000) + "]".repeat(20000)
  // 预设 max_tokens=32768 → rewriteChatBody 无改动、不做 JSON.stringify（避免它先栈溢出），
  // 让 fixChatBody 的 inlineLocalRefs 递归在超深 parameters 上抛错 → 命中 767-769 回退。
  const b = `{"model":"m","max_tokens":32768,"messages":[],"tools":[{"type":"function","function":{"name":"t","parameters":${deep}}}]}`
  const r = await mk(chat, uid("fixthrow"), okFetch)(CHAT_URL, { method: "POST", body: b })
  assert.equal(r.status, 200)
})

test("chatFetch：丢弃无法修的 tool + console.warn (775-776,814-817)", { timeout: 10000 }, async () => {
  const warns = []
  const orig = console.warn
  console.warn = (...a) => warns.push(a.join(" "))
  try {
    const b = JSON.stringify({ model: "m", messages: [], tools: [{ type: "function", function: { parameters: {} } }] })
    const r = await mk(chat, uid("droptool"), okFetch)(CHAT_URL, { method: "POST", body: b })
    assert.equal(r.status, 200)
  } finally { console.warn = orig }
  assert.ok(warns.some((w) => /丢弃无法修正的 tool/.test(w)))
})

test("chatFetch：getBearer 抛错 expired→401 / 其它→502 (783-788)", { timeout: 10000 }, async () => {
  const base = { deviceId: "d", accountId: uid("bearer"), getCreds: async () => ({ cookieHeader: "c" }), fetchImpl: okFetch }
  const exp = createChatFetch({ ...base, tokenManager: { getBearer: async () => { throw Object.assign(new Error("expired"), { signIn: "expired" }) }, invalidate() {} } })
  const r1 = await exp(CHAT_URL, { method: "POST", body })
  assert.equal(r1.status, 401); assert.equal(r1.headers.get("x-magpie-sign-in"), "expired")
  const oth = createChatFetch({ ...base, tokenManager: { getBearer: async () => { throw new Error("net") }, invalidate() {} } })
  assert.equal((await oth(CHAT_URL, { method: "POST", body })).status, 502)
})

test("chatFetch：非法请求头 → 400 (794-795)", { timeout: 10000 }, async () => {
  const r = await mk(chat, uid("badhdr"), okFetch)(CHAT_URL, { method: "POST", body, headers: [["x"]] })
  assert.equal(r.status, 400)
})

test("chatFetch：网络错误 → 503 kept (891)", { timeout: 10000 }, async () => {
  const fn = mk(chat, uid("neterr"), async () => { throw new Error("socket hang up") })
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 503)
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
})

test("chatFetch：401 刷新 token 抛错 expired→透传 / 其它→503 (936-938)", { timeout: 10000 }, async () => {
  const acct = uid("refresh-throw")
  let calls = 0
  const tm = {
    getBearer: async () => { calls += 1; if (calls === 1) return "b1"; throw Object.assign(new Error("gone"), { signIn: "expired" }) },
    invalidate() {},
  }
  const fn = createChatFetch({ tokenManager: tm, deviceId: "d", accountId: acct, getCreds: async () => ({ cookieHeader: "c", bceAccountId: acct }), fetchImpl: async () => new Response("{}", { status: 401 }) })
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.headers.get("x-magpie-sign-in"), "expired")
  // 其它错误 → 503
  let c2 = 0
  const tm2 = { getBearer: async () => { c2 += 1; if (c2 === 1) return "b1"; throw new Error("svc down") }, invalidate() {} }
  const fn2 = createChatFetch({ tokenManager: tm2, deviceId: "d", accountId: uid("refresh-oth"), getCreds: async () => ({ cookieHeader: "c" }), fetchImpl: async () => new Response("{}", { status: 401 }) })
  assert.equal((await fn2(CHAT_URL, { method: "POST", body })).status, 503)
})

test("chatFetch：401 重试路 forward 抛错 → 分类 (944-945)", { timeout: 10000 }, async () => {
  let calls = 0
  const fn = mk(chat, uid("retry-throw"), async () => { calls += 1; if (calls === 1) return new Response("{}", { status: 401 }); throw new Error("reset") })
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 503)
})

test("chatFetch：403 WAF 重试路 forward 抛错 → 分类 (963-964)", { timeout: 10000 }, async () => {
  let calls = 0
  const fn = mk(chat, uid("waf-throw"), async () => { calls += 1; if (calls === 1) return new Response("blocked", { status: 403 }); throw new Error("reset") })
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 503)
})

// ───────────────────────── console-api.mjs 覆盖 ─────────────────────────

test("messageText：对象取字符串值 / 其它 String 化 (22-25)", { timeout: 10000 }, () => {
  assert.equal(consoleApi.messageText({ a: "x", b: 1, c: "y" }), "x y")
  assert.equal(consoleApi.messageText(42), "42")
  assert.equal(consoleApi.messageText(null), "")
})

test("readConsoleResponse：3xx → session_expired (70-75)", { timeout: 10000 }, async () => {
  await assert.rejects(() => consoleApi.readConsoleResponse(new Response(null, { status: 302 }), "u"),
    (e) => e.code === "session_expired" && e.signIn === "expired")
})

test("readConsoleResponse：401 / 403+失效码 → expired (111-116)", { timeout: 10000 }, async () => {
  await assert.rejects(() => consoleApi.readConsoleResponse(new Response(JSON.stringify({ message: "no" }), { status: 401 }), "u"),
    (e) => e.code === "session_expired" && e.signIn === "expired")
  await assert.rejects(() => consoleApi.readConsoleResponse(new Response(JSON.stringify({ code: 10001 }), { status: 403 }), "u"),
    (e) => e.code === "session_expired")
})

test("readConsoleResponse：429 → rate_limited kept (118-123)", { timeout: 10000 }, async () => {
  await assert.rejects(() => consoleApi.readConsoleResponse(new Response(JSON.stringify({ message: "slow" }), { status: 429 }), "u"),
    (e) => e.status === 429 && e.code === "rate_limited" && e.signIn === "kept")
})

test("createConsoleApi：deviceIdFor 成功/抛错回退 (162-163)", { timeout: 10000 }, async () => {
  let seen = null
  const cap = async (_u, init) => { seen = init.headers; return new Response(JSON.stringify({ code: 0, result: {} }), { status: 200 }) }
  const api = consoleApi.createConsoleApi({ cookieHeader: "c", deviceId: "fixed", deviceIdFor: async () => "dyn", fetchImpl: cap })
  await api.get("/x")
  assert.equal(seen["X-Dumate-Device-Id"], "dyn")
  const api2 = consoleApi.createConsoleApi({ cookieHeader: "c", deviceId: "fixed", deviceIdFor: async () => { throw new Error("x") }, fetchImpl: cap })
  await api2.get("/x")
  assert.equal(seen["X-Dumate-Device-Id"], "fixed")
})

test("createConsoleApi：fetch 超时/网络错误 → 信封 (177-185)", { timeout: 10000 }, async () => {
  const to = consoleApi.createConsoleApi({ cookieHeader: "c", fetchImpl: async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }) } })
  await assert.rejects(() => to.get("/x"), (e) => e.status === 504 && e.code === "upstream_timeout" && e.network === true)
  const net = consoleApi.createConsoleApi({ cookieHeader: "c", fetchImpl: async () => { throw new Error("dns") } })
  await assert.rejects(() => net.get("/x"), (e) => e.status === 0 && e.code === "upstream_unavailable" && e.network === true)
})

test("mergeSetCookies：Expires 已过期 → 删除该 cookie (230-232)", { timeout: 10000 }, () => {
  const out = consoleApi.mergeSetCookies("a=1; b=2", ["a=deleted; Expires=Thu, 01 Jan 1970 00:00:00 GMT"])
  assert.equal(out, "b=2")
})

test("fetchUserInfo：302 无 Set-Cookie → session_expired (282-285)", { timeout: 10000 }, async () => {
  const api = { cookieHeader: "c", fetchImpl: async () => new Response(null, { status: 302 }) }
  await assert.rejects(() => consoleApi.fetchUserInfo(api), (e) => e.code === "session_expired" && e.signIn === "expired")
})

// ───────────────────────── 确认缺陷（实际失败） ─────────────────────────

// 缺陷 1：acquireFileLock 在无法删除的 stale 锁（锁路径=目录）上同步死循环，饿死事件循环。
test("缺陷1：锁路径被目录占据 → acquireFileLock 同步死循环（子进程哨兵判定）", { timeout: 10000 }, async () => {
  const childGate = mkdtempSync(join(tmpdir(), "cov-chat-hang-"))
  const child = spawn(NODE, [fileURLToPath(new URL("./hang-child.mjs", import.meta.url)), REPO, childGate], {
    env: { ...process.env, USERPROFILE: home, HOME: home }, stdio: ["ignore", "pipe", "pipe"],
  })
  let out = ""
  child.stdout.on("data", (d) => { out += d })
  child.stderr.on("data", (d) => { out += d })
  const finished = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 4000)
    child.on("exit", () => { clearTimeout(t); resolve(true) })
  })
  try { child.kill("SIGKILL") } catch {}
  try { rmSync(childGate, { recursive: true, force: true }) } catch {}
  assert.ok(finished && /DONE/.test(out),
    "acquireFileLock 在 unlink 失败的 stale 锁上无 sleep/无次数上限地 continue → 同步死循环，4 秒内子进程无任何输出（事件循环被饿死）。stale 分支应在 unlink 失败时退避或回退进程内闸门。")
})

// 缺陷 2：lockIsStale 把「新鲜 mtime + 活 PID 但读内容瞬态失败」误判为 stale，删除活锁，破坏跨进程互斥。
test("缺陷2：活锁读内容 EPERM 被误判 stale 删除 → 请求立即发出（互斥破坏）", { timeout: 10000, skip: process.platform !== "win32" }, async () => {
  const acct = uid("misclass")
  const { lock } = _gatePaths(acct)
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" })) // 新鲜 + 活 PID
  execFileSync("icacls", [lock, "/deny", "*S-1-1-0:(RD)"], { encoding: "utf8" }) // 读内容 EPERM，但 stat/删除仍可用
  const ctl = new AbortController()
  const fn = mk(chat, acct, okFetch)
  const req = fn(CHAT_URL, { method: "POST", body, signal: ctl.signal })
  const winner = await Promise.race([req.then(() => "req"), sleep(400).then(() => "timeout")])
  ctl.abort()
  try { await req } catch {}
  try { execFileSync("icacls", [lock, "/reset"], { encoding: "utf8" }) } catch {}
  try { rmSync(lock, { force: true }) } catch {}
  assert.equal(winner, "timeout",
    "新鲜 mtime + 活 PID 的锁仅因 readFileSync 瞬态 EPERM 就被 lockIsStale 判死并删除，请求 400ms 内立即发出（正确行为应阻塞到 5s 超龄）。跨进程互斥被瞬态读错误破坏。")
})

// 缺陷 3：401 刷新 token 抛非 expired 错误时，原 401 响应 body 未 cancel 即丢弃 → 连接泄漏（契约：早退必须 cancel 未读 body）。
test("缺陷3：401 刷新 token 失败回 503 时未 cancel 原 401 body（连接泄漏）", { timeout: 10000 }, async () => {
  let cancelled = false
  const leakBody = new ReadableStream({ start(c) { c.enqueue(enc.encode("{}")) }, cancel() { cancelled = true } })
  let calls = 0
  const tm = { getBearer: async () => { calls += 1; if (calls === 1) return "b1"; throw new Error("token svc down") }, invalidate() {} }
  const fn = createChatFetch({
    tokenManager: tm, deviceId: "d", accountId: uid("leak401"),
    getCreds: async () => ({ cookieHeader: "c" }),
    fetchImpl: async () => new Response(leakBody, { status: 401, headers: { "content-type": "application/json" } }),
  })
  const r = await fn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 503)
  assert.ok(cancelled, "回 503 前未 cancelBody(原401响应)：未读 body 被直接丢弃，上游连接挂着等 GC → socket 泄漏。应在 return errorResponse 前 cancelBody(res)。")
})
