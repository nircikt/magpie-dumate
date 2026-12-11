// tests/round5.test.mjs —— 0.3.14 第五轮全面自检回归
// chat.mjs 三处真实 bug：
//   A. withBodyIdleTimeout 的 cancel 回调里 reader.cancel(reason) 未接拒绝 Promise → unhandledRejection 崩宿主
//   B. 错误体（429/403/400）读取无上限：上游回错误后挂住 body → 请求永久挂死、串行队列堵塞
//   C. inlineRemoteImage 三条早退路径不 cancel 未读 body → 连接泄漏
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-r5-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "0" // 本组测错误体路径，不吃首字节超时
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "0"
process.env.MAGPIE_DUMATE_ERROR_BODY_MS = "80" // 错误体读取上限压到 80ms，便于测挂住场景
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "0" // 429 退避不抬间隔，避免同账号后续测试排队等退避

import test, { after } from "node:test"
import assert from "node:assert/strict"

after(() => rmSync(gateDir, { recursive: true, force: true }))

const { createChatFetch, inlineRemoteImage, _internal } = await import("../src/chat.mjs")
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const chatBody = JSON.stringify({ model: "kimi-k3", messages: [{ role: "user", content: "hi" }] })

function mkChat(fetchImpl, account = "acct-r5") {
  return createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1", accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl,
  })
}
/** 永不产出、永不关闭的挂住流。 */
const stalled = () => new ReadableStream({ start() {} })
const jsonRes = (status, body) => new Response(
  typeof body === "string" ? body : JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } },
)

// ── A：cancel 回调接住 reader.cancel 的拒绝 Promise ───────────────────────
test("R5 A：SSE 包装流 cancel 时源 reader 已 error，不得产生 unhandledRejection", async () => {
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on("unhandledRejection", onUnhandled)
  try {
    // 源流启动即 error：源 reader 处于 error 态。包装流未读、未关时客户端取消 →
    // cancel 回调调用 reader.cancel(reason)，error 流上 cancel() 返回拒绝 Promise。
    const src = new ReadableStream({ start(c) { c.error(new Error("上游断开")) } })
    const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
    const wrapped = _internal.withBodyIdleTimeout(res, 5_000)
    await wrapped.body.cancel() // 修复前：回调内 reader.cancel 的拒绝 Promise 无人接 → unhandledRejection
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(unhandled.length, 0, `出现 unhandledRejection：${unhandled.map((e) => e?.message ?? e)}`)
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

// ── B：错误体读取必须有上限，挂住即放行 ───────────────────────────────────
test("R5 B：429 体挂住 → 限时限流错误，不永久挂死", async () => {
  const fetchFn = mkChat(async () => new Response(stalled(), { status: 429, headers: { "content-type": "application/json" } }), "acct-429")
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  const elapsed = Date.now() - t0
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
  const j = await r.json()
  assert.equal(j.error.code, "rate_limited")
  assert.ok(elapsed < 2_000, `429 挂住体应在错误体上限内放行，实际 ${elapsed}ms`)
})

test("R5 B：400 体挂住（非 required headers）→ 原样透传，不挂死", async () => {
  const fetchFn = mkChat(async () => new Response(stalled(), { status: 400, headers: { "content-type": "application/json" } }), "acct-400")
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(Date.now() - t0 < 2_000, true, "400 挂住体不得挂死请求")
  assert.equal(r.status, 400) // 读不出内容 → 不误映射成 model_unavailable
})

test("R5 B：403 体挂住 → 保守透传（判不了失效不杀账号），不挂死", async () => {
  const fetchFn = mkChat(async () => new Response(stalled(), { status: 403, headers: { "content-type": "application/json" } }), "acct-403")
  const t0 = Date.now()
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(Date.now() - t0 < 6_000, true, "403 挂住体不得挂死（含一次 3s 重试等待）")
  assert.equal(r.status, 403)
})

test("R5 B：errorBodyText 上限内返回 null 并取消读取", async () => {
  const canceled = { v: false }
  const body = new ReadableStream({ start() {}, cancel() { canceled.v = true } })
  const text = await _internal.errorBodyText(new Response(body, { status: 400 }), 60)
  assert.equal(text, null)
  assert.equal(canceled.v, true, "超时必须取消读取释放分支")
})

// ── C：inlineRemoteImage 早退路径必须 cancel 未读 body（防连接泄漏）────────
test("R5 C：非 200 / 非图片 / 声明超限的下载响应都要取消释放", async () => {
  const mkTracked = (status, contentType, length) => {
    const canceled = { v: false }
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])) }, cancel() { canceled.v = true } })
    const headers = { "content-type": contentType }
    if (length !== undefined) headers["content-length"] = String(length)
    return { res: new Response(body, { status, headers }), canceled }
  }
  // ① 非 200
  let t = mkTracked(404, "image/png")
  assert.equal(await inlineRemoteImage("https://x.test/a.png", async () => t.res), null)
  assert.equal(t.canceled.v, true, "非 200 必须取消未读 body")
  // ② 200 但非图片 MIME
  t = mkTracked(200, "text/html")
  assert.equal(await inlineRemoteImage("https://x.test/a.txt", async () => t.res), null)
  assert.equal(t.canceled.v, true, "非图片 MIME 必须取消未读 body")
  // ③ 200 图片但声明超限
  t = mkTracked(200, "image/png", 20 * 1024 * 1024)
  assert.equal(await inlineRemoteImage("https://x.test/big.png", async () => t.res), null)
  assert.equal(t.canceled.v, true, "声明超限必须取消未读 body")
})

// ── R6：errorBodyText 的 0=不限时语义 + 体积上限 ──────────────────────────
test("R6：errorBodyText ms<=0 表示不限时，正常读完整个 body（不误判超时）", async () => {
  const body = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('{"error":{"message":"余额不足"}}')); c.close() },
  })
  // ms=0：修复前 setTimeout(0) 立即触发 → 永远返回 null；修复后应完整读出。
  const text = await _internal.errorBodyText(new Response(body, { status: 429 }), 0)
  assert.equal(text, '{"error":{"message":"余额不足"}}')
})

test("R6：errorBodyText 超大错误体按 64KB 上限截断并取消读取（防 OOM）", async () => {
  const canceled = { v: false }
  const big = new Uint8Array(256 * 1024).fill(0x61) // 256KB 'a'
  // pull 持续供数、不 close：模拟网络上源源��断的超大错误体，截断后 cancel 才能真正中止源。
  const body = new ReadableStream({
    pull(c) { c.enqueue(big) },
    cancel() { canceled.v = true },
  })
  const text = await _internal.errorBodyText(new Response(body, { status: 400 }), 5_000)
  assert.ok(text !== null && text.length <= 64 * 1024 + 8, `应截断到 ~64KB，实际 ${text?.length}`)
  assert.equal(canceled.v, true, "超限必须取消读取释放连接")
})

// ── R7：错误体修复的集成正确性（clone+截断不吞原 body / 超大 400 仍映射）────
test("R7：errorBodyText 截断 clone 分支后，原响应 body 仍完整可读（tee+cap 不吞原 body）", async () => {
  const full = "x".repeat(200 * 1024) // 200KB，远超 64KB 上限
  const res = new Response(full, { status: 403, headers: { "content-type": "application/json" } })
  const truncated = await _internal.errorBodyText(res.clone(), 5_000)
  assert.ok(truncated !== null && truncated.length <= 64 * 1024 + 8, "clone 分支应被截断")
  // 关键：原 res.body 未被消费/取消，必须仍能完整读出（403/400 透传依赖此性质）。
  const original = await res.text()
  assert.equal(original.length, full.length, "原 body 不得被 clone 截���吞掉")
  assert.equal(original, full)
})

test("R7：400 超大体含 required headers invalid（关键词在前 64KB）→ 仍映射 404", async () => {
  const body = JSON.stringify({ error: { message: "required headers invalid" } }) + "x".repeat(200 * 1024)
  const fetchFn = mkChat(async () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }), "acct-400big")
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(r.status, 404)
  const j = await r.json()
  assert.equal(j.error.code, "model_unavailable")
})

