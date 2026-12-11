// tests/round13.test.mjs —— 第十三轮：chat.mjs（全仓最大文件）与 schema-fix 可满足性
// 环境变量在模块加载时读取，必须「先设环境变量，再动态 import」。
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "dum-home-r13-"))
const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-r13-"))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_IMAGE_TIMEOUT_MS = "300"
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "5000"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "200"

import test, { after } from "node:test"
import assert from "node:assert/strict"

after(() => {
  rmSync(gateDir, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

const { inlineRemoteImage, createChatFetch, _internal } = await import("../src/chat.mjs")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const req = () => new Request(CHAT_URL, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }] }),
})
const mkFetch = (responses) => {
  let i = 0
  return async () => responses[Math.min(i++, responses.length - 1)]()
}
const chat = (responses, account) => createChatFetch({
  tokenManager: { getBearer: async () => "bearer", invalidate() {} },
  deviceId: "dev-1",
  accountId: account,
  getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
  fetchImpl: mkFetch(responses),
})

// ── BUG 1：图片 body 停滞不得让整条聊天请求永久挂死 ──────────────────────────
test("R13-1 stalled image body must be cut by the watchdog, not hang forever", { timeout: 8000 }, async () => {
  const stalled = () => new Response(
    new ReadableStream({ start() {} }), // 回头 200 后永不吐字节
    { status: 200, headers: { "content-type": "image/png" } },
  )
  // 宿主 fetchImpl 吞 AbortSignal：忽略 signal，模拟真实宿主行为
  const r = await Promise.race([
    inlineRemoteImage("https://example.com/a.png", async () => stalled()),
    sleep(2000).then(() => "HUNG"),
  ])
  assert.notEqual(r, "HUNG", "inlineRemoteImage hung: watchdog only covered the fetch head")
  assert.equal(r, null)
})

// ── BUG 2：超时后迟到的响应必须 cancel body ─────────────────────────────────
test("R13-2 a late image response after timeout must have its body cancelled", { timeout: 8000 }, async () => {
  let cancelled = false
  const late = () => new Response(
    new ReadableStream({ start() {}, cancel() { cancelled = true } }),
    { status: 200, headers: { "content-type": "image/png" } },
  )
  const r = await inlineRemoteImage("https://example.com/b.png", async () => { await sleep(450); return late() })
  assert.equal(r, null)
  await sleep(200)
  assert.equal(cancelled, true, "late response body never cancelled: connection leaks until GC")
})

// ── BUG 3：重试路撞死模型 400 必须与首路一样映射 404 ─────────────────────────
const deadModel400 = () => new Response(
  JSON.stringify({ error: { message: "required headers invalid: bad request" } }),
  { status: 400, headers: { "content-type": "application/json" } },
)
test("R13-3a 401 retry hitting a dead model must map to 404 like the first path", async () => {
  const f = chat([
    () => new Response("{}", { status: 401 }),
    deadModel400,
  ], "r13a")
  const res = await f(req())
  assert.equal(res.status, 404, "retry path leaked a bare 400; host will not shelve the model")
})

test("R13-3b 403 WAF retry hitting a dead model must map to 404", async () => {
  const f = chat([
    () => new Response("WAF blocked", { status: 403 }),
    deadModel400,
  ], "r13b")
  const res = await f(req())
  assert.equal(res.status, 404)
})

test("R13-3c first path dead model mapping must still work", async () => {
  const f = chat([deadModel400], "r13c")
  assert.equal((await f(req())).status, 404)
})

// ── BUG 4：持续吐字节的单个长 SSE 事件不得被空闲看门狗腰斩 ───────────────────
test("R13-4 a long single SSE event with steady bytes must not be cut as idle", async () => {
  const enc = new TextEncoder()
  const src = new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(enc.encode('data: {"big":"'))
      for (let i = 0; i < 10; i++) { await sleep(50); ctrl.enqueue(enc.encode("x".repeat(64))) }
      ctrl.enqueue(enc.encode('"}\n\n'))
      ctrl.close()
    },
  })
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = _internal.withBodyIdleTimeout(res, 200)
  const text = await out.text()
  assert.equal(text.includes("upstream_timeout"), false, "active stream was cut as idle")
  const line = text.split("\n").find((l) => l.startsWith("data: "))
  assert.ok(line, "no data line survived")
  JSON.parse(line.slice(6)) // 损坏的半行会在这里抛
})

test("R13-5 keepalive-only stream must still time out (control)", async () => {
  const enc = new TextEncoder()
  const src = new ReadableStream({
    start(ctrl) {
      const t = setInterval(() => { try { ctrl.enqueue(enc.encode(": keepalive\n\n")) } catch { clearInterval(t) } }, 40)
      setTimeout(() => { clearInterval(t); try { ctrl.close() } catch {} }, 600)
    },
  })
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const text = await _internal.withBodyIdleTimeout(res, 150).text()
  assert.ok(text.includes("upstream_timeout"), "keepalive-only stream should time out")
})

test("R13-6 timeout error frame must not be glued onto a half data line", async () => {
  const enc = new TextEncoder()
  const src = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode('data: {"big":"'))
      setTimeout(() => { try { ctrl.close() } catch {} }, 500)
    },
  })
  const res = new Response(src, { status: 200, headers: { "content-type": "text/event-stream" } })
  const text = await _internal.withBodyIdleTimeout(res, 150).text()
  const errLine = text.split("\n").find((l) => l.startsWith("data: ") && l.includes("upstream_timeout"))
  assert.ok(errLine, "no error frame emitted")
  JSON.parse(errLine.slice(6)) // 拼在半行后面时这里必炸
})

// ── BUG 5：200 JSON 信封 429 必须透传上游 Retry-After ────────────────────────
test("R13-7 200 JSON envelope with error.status 429 must keep upstream retry-after", async () => {
  const f = chat([
    () => new Response(
      JSON.stringify({ error: { message: "user_rate_limit_exceeded", status: 429 } }),
      { status: 200, headers: { "content-type": "application/json", "retry-after": "30" } },
    ),
  ], "r13d")
  const res = await f(req())
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "30", "upstream Retry-After lost when rebuilding the envelope")
})