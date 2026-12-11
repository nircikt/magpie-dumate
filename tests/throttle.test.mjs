// tests/throttle.test.mjs —— 账号级节流：全进程串行 + 自适应间隔 + 可取消
// 间隔在模块加载时读取，必须「先设环境变量，再动态 import」。
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-throttle-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "250"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "400"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "150"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "200"

import test, { after } from "node:test"
import assert from "node:assert/strict"

after(() => rmSync(gateDir, { recursive: true, force: true }))

const { createChatFetch, _throttleState } = await import("../src/chat.mjs")

const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"

function makeFetch(log, { delay = 40, status = 200 } = {}) {
  return async () => {
    log.push({ phase: "start", at: Date.now() })
    await new Promise((r) => setTimeout(r, delay))
    log.push({ phase: "end", at: Date.now() })
    return new Response("{}", { status })
  }
}

function makeFetchFor(account, log, opts) {
  return createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl: makeFetch(log, opts),
  })
}

const body = JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }] })

test("环境变量生效：基础间隔 250ms，退避下限 400ms", () => {
  const s = _throttleState()
  assert.equal(s.baseIntervalMs, 250)
  assert.equal(s.backoffFloorMs, 400)
})

test("闸门挂 globalThis：多份插件模块共享同一条队列", () => {
  assert.ok(globalThis.__magpieDumateGates instanceof Map, "闸门必须挂在 globalThis 上，否则网关与 GUI 测试各排各的队")
})

test("并发 3 个请求 → 串行执行，相邻发起间隔 ≥ 250ms", async () => {
  const log = []
  const fetchFn = makeFetchFor("acct-throttle", log)
  await Promise.all([1, 2, 3].map(() => fetchFn(CHAT_URL, { method: "POST", body })))

  const starts = log.filter((e) => e.phase === "start").map((e) => e.at)
  const ends = log.filter((e) => e.phase === "end").map((e) => e.at)
  assert.equal(starts.length, 3)
  assert.ok(starts[1] >= ends[0], "第 2 个请求在上一个结束前就发起了（没串行）")
  assert.ok(starts[2] >= ends[1], "第 3 个请求在上一个结束前就发起了（没串行）")
  for (let i = 1; i < starts.length; i++) {
    assert.ok(starts[i] - starts[i - 1] >= 240, `相邻发起间隔只有 ${starts[i] - starts[i - 1]}ms`)
  }
})

test("不同账号互不阻塞", async () => {
  const logA = []
  const logB = []
  const a = makeFetchFor("acct-a", logA)
  const b = makeFetchFor("acct-b", logB)
  const t0 = Date.now()
  await Promise.all([
    a(CHAT_URL, { method: "POST", body }),
    a(CHAT_URL, { method: "POST", body }),
    b(CHAT_URL, { method: "POST", body }),
  ])
  const total = Date.now() - t0
  assert.ok(total < 600, `不同账号被互相阻塞了，总耗时 ${total}ms`)
  assert.equal(logA.length, 4)
  assert.equal(logB.length, 2)
})

test("429 后间隔跳到退避下限（400ms），而不是继续按 250ms 打", async () => {
  const stamps = []
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-429",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-429" }),
    fetchImpl: async () => {
      stamps.push(Date.now())
      return new Response("rate", { status: 429 })
    },
  })
  const r1 = await fetchFn(CHAT_URL, { method: "POST", body })
  const r2 = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.equal(r1.status, 429)
  assert.equal(r2.status, 429)
  assert.equal(stamps.length, 2)
  assert.ok(stamps[1] - stamps[0] >= 380, `429 后只等了 ${stamps[1] - stamps[0]}ms，没退避`)
  const st = _throttleState().perKey["acct-429"]
  assert.ok(st.interval >= 400, `退避间隔应 ≥400ms，实际 ${st.interval}`)
})

test("客户端取消 → 排队中的请求不发上游（僵尸请求归零）", async () => {
  const log = []
  const fetchFn = makeFetchFor("acct-abort", log, { delay: 120 })
  const ctl = new AbortController()

  const first = fetchFn(CHAT_URL, { method: "POST", body })
  const second = fetchFn(CHAT_URL, { method: "POST", body, signal: ctl.signal })
  setTimeout(() => ctl.abort(), 30)

  await first
  const secondRes = await second
  // 取消的请求不会发上游：插件回 499（用户取消，不当失败），客户端已断开。
  assert.equal(secondRes.status, 499)
  assert.match(await secondRes.text(), /取消|Abort|timeout/i)
  // 上游只应被调用一次：第二个在闸门里就被取消，没有发出去
  assert.equal(log.filter((e) => e.phase === "start").length, 1, "被取消的请求仍然打到了上游")
})

test("请求体在发出前已被修形（tools 缺 type）", async () => {
  let seen = null
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-shape",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-shape" }),
    fetchImpl: async (_url, init) => {
      seen = JSON.parse(init.body)
      return new Response("{}", { status: 200 })
    },
  })
  const bad = JSON.stringify({
    model: "kimi-k31",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "read", parameters: { properties: { p: { type: "string" } } } } }],
  })
  await fetchFn(CHAT_URL, { method: "POST", body: bad })
  assert.equal(seen.tools[0].function.parameters.type, "object")
})

test("上游 WAF 403 → 等 3s 重试一次；登录失效 403 不重试", async () => {
  let calls = 0
  const waf = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-waf",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-waf" }),
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) return new Response("blocked", { status: 403 })
      return new Response("{}", { status: 200 })
    },
  })
  const t0 = Date.now()
  const r = await waf(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 200, "WAF 403 应重试一次后成功")
  assert.equal(calls, 2)
  assert.ok(Date.now() - t0 >= 2900, "重试前应等 3 秒")

  let loginCalls = 0
  const expired = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-expired",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-expired" }),
    fetchImpl: async () => {
      loginCalls += 1
      return new Response(JSON.stringify({ message: "登录凭证已过期" }), { status: 403 })
    },
  })
  const r2 = await expired(CHAT_URL, { method: "POST", body })
  assert.equal(r2.status, 403)
  assert.equal(r2.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(loginCalls, 1, "登录失效 403 不应重试")
})

test("上游挂住不回 → 首字节超时断开，队列继续（不让一个请求堵死全队）", async () => {
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-hang",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-hang" }),
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")))
      }),
  })
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 504)
  assert.match(await r.text(), /未响应/)
  assert.ok(Date.now() - t0 < 1000, `首字节超时应在 150ms 左右触发，实际 ${Date.now() - t0}ms`)
})
test("200 SSE 头只发 keepalive 无正文 → body 空闲超时注入错误并结束流", async () => {
  // 复现 DuMate 限流真实表现：header 立即 200，body 只有 : keepalive 注释帧，
  // 真实 data 永不来 —— header 超时（150ms）在此场景根本触发不了。
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-idle",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-idle" }),
    fetchImpl: async () => {
      const enc = new TextEncoder()
      return new Response(
        new ReadableStream({
          start(ctrl) {
            const t = setInterval(() => {
              try { ctrl.enqueue(enc.encode(": keepalive\n\n")) } catch { clearInterval(t) }
            }, 30)
            setTimeout(() => { clearInterval(t); try { ctrl.close() } catch {} }, 600)
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  const text = await r.text()
  const elapsed = Date.now() - t0
  assert.equal(r.status, 200)
  assert.match(text, /upstream_timeout/)
  assert.match(text, /无正文响应/)
  assert.ok(elapsed < 1000, `body 空闲超时应在 200ms 左右触发，实际 ${elapsed}ms`)
})
test("429 透传 retry-after 并用干��错误体重建（重试由文案判，不由头判）", async () => {
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-429",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-429" }),
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: "user_rate_limit_exceeded. 用户级限流" } }),
      { status: 429, headers: { "retry-after": "1", "content-type": "application/json" } },
    ),
  })
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 429)
  // 契约：429 必带 Retry-After；是否重试由错误体 creditWords+brokeWords 判，绑头无效。
  assert.equal(r.headers.get("retry-after"), "1", "契约要求 429 透传 Retry-After")
  assert.equal(r.headers.get("content-type"), "application/json")
  const j = await r.json()
  assert.match(j.error.message, /user_rate_limit_exceeded/)
  assert.match(j.error.message, /余额不足/, '必须含 brokeWords+creditWords 命中词，让 magpie 判 failCredit 不重试')
  assert.equal(j.error.code, "rate_limited")
})