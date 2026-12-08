// tests/throttle.test.mjs —— 验证账号级节流：串行 + 最小发起间隔
// 注意：间隔在模块加载时读取，所以必须「先设环境变量，再动态 import」。
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "250"

import test from "node:test"
import assert from "node:assert/strict"

const { createChatFetch, _throttleState } = await import("../src/chat.mjs")

const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"

function makeFetch(log, { delay = 40 } = {}) {
  return async () => {
    const start = Date.now()
    log.push({ phase: "start", at: start })
    await new Promise((r) => setTimeout(r, delay))
    log.push({ phase: "end", at: Date.now() })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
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

test("环境变量生效：最小间隔 250ms", () => {
  assert.equal(_throttleState().minIntervalMs, 250)
})

test("并发 3 个请求 → 串行执行，相邻发起间隔 ≥ 250ms", async () => {
  const log = []
  const fetchFn = makeFetchFor("acct-throttle", log)
  await Promise.all([1, 2, 3].map(() => fetchFn(CHAT_URL, { method: "POST", body })))

  const starts = log.filter((e) => e.phase === "start").map((e) => e.at)
  const ends = log.filter((e) => e.phase === "end").map((e) => e.at)
  assert.equal(starts.length, 3)
  assert.equal(ends.length, 3)

  // 串行：第 2 个 start 必须在第 1 个 end 之后
  assert.ok(starts[1] >= ends[0], `第 2 个请求在第一个结束前就发起了：${starts[1]} < ${ends[0]}`)
  assert.ok(starts[2] >= ends[1], "第 3 个请求在第二个结束前就发起了")

  // 间隔
  for (let i = 1; i < starts.length; i++) {
    const gap = starts[i] - starts[i - 1]
    assert.ok(gap >= 240, `相邻发起间隔只有 ${gap}ms，小于 250ms`)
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
  // 两个账号并行 → 总耗时应明显小于「3 个串行（2×250ms + 3×40ms ≈ 620ms）」
  const total = Date.now() - t0
  assert.ok(total < 600, `不同账号被互相阻塞了，总耗时 ${total}ms`)
  assert.equal(logA.length, 4)
  assert.equal(logB.length, 2)
})

test("失败的请求也占一个间隔（限流按请求数算）", async () => {
  const stamps = []
  const fetchFn = createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: "acct-fail",
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: "acct-fail" }),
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
  assert.ok(stamps[1] - stamps[0] >= 240, `429 之后没等够间隔：${stamps[1] - stamps[0]}ms`)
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
