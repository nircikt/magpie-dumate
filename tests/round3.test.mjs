// tests/round3.test.mjs —— 0.3.12 第三轮全面自检回归
// W1 store tmp 泄漏 / D1 addon worker 静默退出 / D2 登录 profile 清理干 /
// B1 CDP 无超时永挂 / T3 任务提问僵尸循环 / DR1 draw 归一 /
// SSE 重试追踪三元组再生 + 丢弃 body 取消 + 403 等待可取消 / usage 单飞共享。
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { createHash } from "node:crypto"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-r3-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "4000"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "4000"

import test, { after } from "node:test"
import assert from "node:assert/strict"

const scratch = mkdtempSync(join(tmpdir(), "dum-r3-"))
after(() => {
  rmSync(gateDir, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
  delete globalThis.__magpieDumateUsageCache
  delete globalThis.__magpieDumateUsageInflight
})

const { writeJson } = await import("../src/store.mjs")
const { deriveWithAddon } = await import("../src/device.mjs")
const { browserCookieLogin } = await import("../src/desktop.mjs")
const { _internal: browserInternal } = await import("../src/browser-login.mjs")
const { _internal: tasksInternal } = await import("../src/tasks.mjs")
const { consolePostRaw, isNonPointsPrize } = await import("../src/draw.mjs")
const { createUsage } = await import("../src/usage.mjs")
const { createChatFetch } = await import("../src/chat.mjs")
const { CLIENT_VERSION, CHANNEL } = await import("../src/context.mjs")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── W1：rename 全败时 tmp 必须清掉 ─────────────────────────────
test("W1 writeJson rename 全部失败返回 false 且不残留 .tmp 文件", () => {
  const dir = join(scratch, "w1")
  mkdirSync(dir, { recursive: true })
  const target = join(dir, "state.json")
  mkdirSync(target) // 目标是目录 → renameSync 必败，走满 6 次退避
  assert.equal(writeJson(target, { a: 1 }), false)
  const leftovers = readdirSync(dir).filter((n) => n.includes(".tmp-"))
  assert.deepEqual(leftovers, [], "rename 失败后 tmp 文件必须删除，否则 ~/.cache/magpie 积垃圾")
})

// ── D1：addon worker 静默 exit(0) 不得永挂 ─────────────────────
test("D1 deriveWithAddon：worker 无消息退出(0) 必须 reject 而不是永挂", async () => {
  const fake = join(scratch, "silent-addon.js")
  writeFileSync(fake, "process.exit(0)\n") // require 即退出，不 postMessage
  await assert.rejects(
    () => deriveWithAddon(fake),
    /退出码 0/,
    "静默退出必须落定 Promise，否则 getDeviceId → loader 整链卡死",
  )
})

test("D1 deriveWithAddon：addon 抛错走 ok:false 消息拒绝", async () => {
  const fake = join(scratch, "throw-addon.js")
  writeFileSync(fake, 'throw new Error("addon boom")\n')
  await assert.rejects(() => deriveWithAddon(fake), /addon boom/)
})

// ── D2：登录失败路径必须等浏览器退出并删净一次性 profile ────────
test("D2 browserCookieLogin 失败后不泄漏 dumate-login-* profile 目录", async () => {
  // 隔离 TEMP/TMP：并行测试也会在共享 %TEMP% 建 dumate-login-*，必须只审本用例自己的临时根。
  const savedTemp = process.env.TEMP
  const savedTmp = process.env.TMP
  const isolated = mkdtempSync(join(tmpdir(), "dumate-d2-isolated-"))
  process.env.TEMP = isolated
  process.env.TMP = isolated
  try {
    await assert.rejects(
      () => browserCookieLogin({
        url: "https://login.bce.baidu.com/",
        timeoutMs: 700,
        browser: { name: "node", path: process.execPath }, // node 吃不下 Chromium flags，立即退出
        onCapture: async () => ({ done: false, error: "x" }),
      }),
      /调试端口|登录/,
    )
    const leaked = readdirSync(isolated).filter((n) => n.startsWith("dumate-login-"))
    assert.deepEqual(leaked, [], "失败路径必须清理一次性 profile（等子进程退出再删）")
  } finally {
    if (savedTemp === undefined) delete process.env.TEMP; else process.env.TEMP = savedTemp
    if (savedTmp === undefined) delete process.env.TMP; else process.env.TMP = savedTmp
    try { rmSync(isolated, { recursive: true, force: true }) } catch {}
  }
})

// ── B1：CDP 调用必须有超时/关闭落定 ────────────────────────────
function wsServer({ destroyOnUpgrade = false } = {}) {
  const srv = createServer((_req, res) => { res.writeHead(404); res.end() })
  const sockets = new Set()
  srv.on("upgrade", (req, socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    const accept = createHash("sha1")
      .update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64")
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.on("data", (buf) => {
      // 客户端 close 帧（0x88）直接断开，免得 close 握手挂住测试进程。
      if (buf?.[0] === 0x88) socket.destroy()
    })
    socket.on("error", () => {})
    if (destroyOnUpgrade) socket.destroy()
  })
  srv.destroyAll = () => { for (const s of sockets) { try { s.destroy() } catch {} } }
  return srv
}

test("B1 cdpCookies：页面永不回应时 5s 超时拒绝，而不是永挂", async () => {
  const srv = wsServer()
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  const port = srv.address().port
  const t0 = Date.now()
  try {
    await assert.rejects(
      () => browserInternal.cdpCookies(`ws://127.0.0.1:${port}/devtools/page/1`),
      /超时/,
    )
    assert.ok(Date.now() - t0 < 9_000, "必须在超时上限内落定")
  } finally {
    srv.destroyAll()
    srv.close()
  }
})

test("B1 cdpCookies：握手后 socket 立刻关闭也必须拒绝（close 落定）", async () => {
  const srv = wsServer({ destroyOnUpgrade: true })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  const port = srv.address().port
  try {
    await assert.rejects(
      () => browserInternal.cdpCookies(`ws://127.0.0.1:${port}/devtools/page/1`),
      /关闭|连不上|超时/,
    )
  } finally {
    srv.destroyAll()
    srv.close()
  }
})

// ── T3：任务提问 deadline 已过，一个请求都不发 ─────────────────
test("T3 sendTaskQuery：deadline 已过 → 零请求（防僵尸扣费）", { timeout: 10000 }, async () => {
  let calls = 0
  await assert.rejects(
    () => tasksInternal.sendTaskQuery({
      fetchImpl: async () => { calls += 1; return new Response("", { status: 500 }) },
      bearer: "b", query: "q", deviceId: "d",
      deadlineMs: Date.now() - 1, model: "only-model",
    }),
    (e) => e?.code === "deadline",
  )
  assert.equal(calls, 0, "预算已过：连 fetch 都不能发")
})
// ── DR1：draw consolePostRaw 与 console-api 同纪律 ─────────────
const drawCreds = { cookieHeader: "bce-sessionid=x", csrftoken: "csrf-1", uid: "u" }

test("DR1 字符串成功码 \"0\" / 200 / success:true / 无 code 有 result 都算成功", async () => {
  for (const body of [
    { code: "0", result: { remaining_draws: 0 } },
    { code: 200, result: { remaining_draws: 0 } },
    { success: true, result: { remaining_draws: 0 } },
    { result: { remaining_draws: 0 } },
  ]) {
    const r = await consolePostRaw(
      async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      drawCreds, "dev", "/api/dumate/activity/growth-plan/draw", {},
    )
    assert.deepEqual(r, { remaining_draws: 0 })
  }
})

test("DR1 正文读取失败带分类（504/upstream_timeout，kept），不抛裸 Error", async () => {
  const bad = { text: async () => { const e = new Error("socket hang up"); e.name = "TimeoutError"; throw e } }
  await assert.rejects(
    () => consolePostRaw(async () => bad, drawCreds, "dev", "/x", {}),
    (e) => e.status === 504 && e.code === "upstream_timeout" && e.signIn === "kept",
  )
})

test("DR1 HTTP 401 一律 session_expired；403 WAF 非 JSON 不杀账号", async () => {
  await assert.rejects(
    () => consolePostRaw(
      async () => new Response(JSON.stringify({ code: 500, message: "internal" }), { status: 401 }),
      drawCreds, "dev", "/x", {},
    ),
    (e) => e.code === "session_expired" && e.signIn === "expired",
  )
  await assert.rejects(
    () => consolePostRaw(async () => new Response("<html>WAF</html>", { status: 403 }), drawCreds, "dev", "/x", {}),
    (e) => e.code === "upstream_error" && e.signIn === "kept",
  )
})

test("DR1 请求头与 console-api 同源：channel/version/UA/csrf 齐全", async () => {
  let seen
  await consolePostRaw(
    async (_url, init) => { seen = new Headers(init.headers); return new Response(JSON.stringify({ code: 0, result: {} }), { status: 200 }) },
    drawCreds, "dev-9", "/x", {}, { "X-Bce-Request-Id": "rid-1" },
  )
  assert.equal(seen.get("x-dumate-channel"), CHANNEL)
  assert.equal(seen.get("dumate-version"), CLIENT_VERSION)
  assert.equal(seen.get("x-dumate-device-id"), "dev-9")
  assert.equal(seen.get("csrftoken"), "csrf-1")
  assert.equal(seen.get("x-bce-request-id"), "rid-1")
  assert.match(seen.get("user-agent"), /qianfan-desktop-app/)
})

test("DR1 prize_type 大小写不敏感：points/POINTS 都是积分奖", () => {
  assert.equal(isNonPointsPrize({ prize_type: "points", prize_name: "10积分" }), false)
  assert.equal(isNonPointsPrize({ prize_type: "POINTS", prize_name: "10积分" }), false)
  assert.equal(isNonPointsPrize({ prize_type: "PHYSICAL", prize_name: "MacBook" }), true)
})

// ── SSE 遗留：重试追踪三元组再生 / 丢弃 body 取消 / 403 可取消 ──
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const chatBody = JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }] })

function mkChat(fetchImpl, { account = "acct-r3", tokenManager } = {}) {
  return createChatFetch({
    tokenManager: tokenManager ?? { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl,
  })
}

function trackedStream(text, flags) {
  return new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() },
    cancel() { flags.cancelled = true },
  })
}

test("SSE 401 重试重新生成 X-Dumate-Request-Id/Traceparent/Baggage，且取消原 body", async () => {
  const flags = { cancelled: false }
  const seen = []
  let calls = 0
  const fetchFn = mkChat(async (_url, init) => {
    calls += 1
    const h = new Headers(init.headers)
    seen.push({ rid: h.get("x-dumate-request-id"), tp: h.get("traceparent"), bg: h.get("baggage") })
    if (calls === 1) {
      return new Response(trackedStream('{"error":"unauthorized"}', flags), { status: 401, headers: { "content-type": "application/json" } })
    }
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  }, {
    account: "acct-r3-rid",
    tokenManager: { getBearer: async () => "fresh", invalidate() {} },
  })
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(r.status, 200)
  assert.equal(calls, 2)
  assert.ok(seen[0].rid && seen[1].rid && seen[0].rid !== seen[1].rid, "重试必须换新 request-id")
  assert.notEqual(seen[0].tp, seen[1].tp, "重试必须换新 traceparent")
  assert.notEqual(seen[0].bg, seen[1].bg, "baggage 里的 request_id 同步更新")
  assert.equal(flags.cancelled, true, "被丢弃的 401 原响应 body 必须 cancel 释放连接")
})

test("SSE 429 归一：原响应 body 被完整消费（连接释放），retry-after 透传", async () => {
  let original
  const fetchFn = mkChat(async () => {
    original = new Response(
      JSON.stringify({ error: { message: "user_rate_limit_exceeded" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "30" } },
    )
    return original
  }, { account: "acct-r3-429" })
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "30")
  const j = await r.json()
  assert.match(j.error.message, /余额不足/)
  assert.equal(original.bodyUsed, true, "被丢弃的 429 原响应必须读尽/取消，不能挂着连接等 GC")
})

test("SSE 403 WAF 等待可被用户取消打断：499 且不再发重试", async () => {
  let calls = 0
  const fetchFn = mkChat(async () => {
    calls += 1
    return new Response("WAF blocked", { status: 403 })
  }, { account: "acct-r3-403" })
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 100)
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody, signal: ctl.signal })
  const elapsed = Date.now() - t0
  assert.equal(r.status, 499, "取消必须映射 499 client_closed")
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(elapsed < 2_500, `等待必须被打断（实际 ${elapsed}ms，原实现死等 3s）`)
  assert.equal(calls, 1, "取消后不得再发重试请求")
})

// ── usage：跨实例共享缓存 + 同账号单飞 ─────────────────────────
test("usage 并发单飞：两个宿主实例同时查额度只打一次上游，且共享缓存", async () => {
  delete globalThis.__magpieDumateUsageCache
  delete globalThis.__magpieDumateUsageInflight
  let calls = 0
  const deps = {
    credsOf: () => ({ cookieHeader: "c", uid: "u-r3-single" }),
    consoleApiFor: () => ({
      get: async () => {
        calls += 1
        await sleep(60)
        return { totalPoints: 100, usedPoints: 10, subscription: [], incremental: [] }
      },
    }),
  }
  const u1 = createUsage(deps)
  const u2 = createUsage(deps)
  const getAuth = async () => ({ access: "cookie:c", uid: "u-r3-single" })
  const [a, b] = await Promise.all([u1(getAuth), u2(getAuth)])
  assert.equal(calls, 1, "同账号并发必须单飞")
  assert.deepEqual(a, b)
  const c = await u2(getAuth)
  assert.equal(calls, 1, "第二个实例必须命中共享缓存")
  assert.deepEqual(c, a)
  delete globalThis.__magpieDumateUsageCache
  delete globalThis.__magpieDumateUsageInflight
})
