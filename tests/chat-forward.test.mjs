// tests/chat-forward.test.mjs —— 0.3.11 全面自检回归（C1/C4/C5：转发与错误映射）
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-forward-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "2000"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "2000"

import test, { after } from "node:test"
import assert from "node:assert/strict"
after(() => rmSync(gateDir, { recursive: true, force: true }))

const { createChatFetch } = await import("../src/chat.mjs")
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const body = JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }] })

function mk(fetchImpl, { account = "acct-fwd", tokenManager } = {}) {
  return createChatFetch({
    tokenManager: tokenManager ?? { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl,
  })
}

test("C1 200+JSON 错误信封归一成错误响应，不当成功流透传", async () => {
  const fetchFn = mk(async () => new Response(
    JSON.stringify({ error: { message: "upstream exploded", code: "bad" } }),
    { status: 200, headers: { "content-type": "application/json" } },
  ))
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.notEqual(r.status, 200, "200 藏业务错误必须归一，不能原样透传")
  const j = await r.json()
  assert.match(j.error.message, /upstream exploded/)
})

test("C1 200+JSON 正常完成体原样保留", async () => {
  const completion = { choices: [{ message: { role: "assistant", content: "ok" } }], usage: { total_tokens: 3 } }
  const fetchFn = mk(async () => new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } }))
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 200)
  assert.deepEqual(await r.json(), completion)
})

test("C4 客户端取消（AbortError）映射 499，不当 504 失败", async () => {
  const fetchFn = mk(async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e })
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 499)
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
})

test("C5 401 换 token 重试撞 429 → 走同一套归一（余额不足 + retry-after）", async () => {
  let calls = 0
  const fetchFn = mk(async () => {
    calls += 1
    if (calls === 1) return new Response("{}", { status: 401 })
    return new Response(JSON.stringify({ error: { message: "user_rate_limit_exceeded" } }), { status: 429, headers: { "retry-after": "30", "content-type": "application/json" } })
  }, {
    account: "acct-retry429",
    tokenManager: { getBearer: async () => (calls === 0 ? "bearer" : "fresh"), invalidate() {} },
  })
  const r = await fetchFn(CHAT_URL, { method: "POST", body })
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "30")
  const j = await r.json()
  assert.match(j.error.message, /余额不足/, "重试 429 也必须命中 failCredit 文案，防宿主重试风暴")
  assert.equal(j.error.code, "rate_limited")
})