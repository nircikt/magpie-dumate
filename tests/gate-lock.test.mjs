// tests/gate-lock.test.mjs —— 锁本身：活锁阻塞、stale 自愈、损坏状态、慢响应不回退 lastStart
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, unlinkSync, utimesSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-lock-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "200"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "300"

const A = await import("../src/chat.mjs?lock=a")
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const body = JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "hi" }] })

function make(mod, account, fn) {
  return mod.createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1",
    accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account }),
    fetchImpl: fn,
  })
}

after(() => rmSync(gateDir, { recursive: true, force: true }))

test("活 PID 的新鲜锁会挡住请求，删锁后放行", async () => {
  const account = "acct-live-lock"
  const { lock } = A._gatePaths(account)
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }))
  let started = 0
  const p = make(A, account, async () => {
    started = Date.now()
    return new Response("{}", { status: 200 })
  })(CHAT_URL, { method: "POST", body })
  const t0 = Date.now()
  setTimeout(() => { try { unlinkSync(lock) } catch {} }, 120)
  await p
  assert.ok(started - t0 >= 100, `活锁没有挡住请求：${started - t0}ms`)
})

test("mtime 超龄的锁即使 PID 活着也自愈", async () => {
  const account = "acct-stale-lock"
  const { lock } = A._gatePaths(account)
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }))
  const old = new Date(Date.now() - 10_000)
  utimesSync(lock, old, old)
  const t0 = Date.now()
  await make(A, account, async () => new Response("{}", { status: 200 }))(CHAT_URL, { method: "POST", body })
  assert.ok(Date.now() - t0 < 1000, "stale 锁没有自愈")
})

test("损坏状态文件不抛错，请求后原子重建", async () => {
  const account = "acct-corrupt-state"
  const { state } = A._gatePaths(account)
  writeFileSync(state, "{garbage")
  await make(A, account, async () => new Response("{}", { status: 200 }))(CHAT_URL, { method: "POST", body })
  const st = JSON.parse(readFileSync(state, "utf8"))
  assert.ok(st.lastStart > 0)
})

test("慢响应 persist 不会把共享 lastStart 回退（H1）", async () => {
  delete globalThis.__magpieDumateGates
  const B = await import("../src/chat.mjs?lock=b")
  const account = "acct-slow-persist"
  const starts = []
  const slow = async () => {
    starts.push(Date.now())
    await new Promise((r) => setTimeout(r, 300))
    return new Response("{}", { status: 200 })
  }
  const fast = async () => {
    starts.push(Date.now())
    return new Response("{}", { status: 200 })
  }
  await Promise.all([
    make(A, account, slow)(CHAT_URL, { method: "POST", body }),
    make(B, account, fast)(CHAT_URL, { method: "POST", body }),
  ])
  await make(A, account, fast)(CHAT_URL, { method: "POST", body })
  assert.equal(starts.length, 3)
  assert.ok(starts[1] - starts[0] >= 180, `第二次发起间隔 ${starts[1] - starts[0]}ms`)
  assert.ok(starts[2] - starts[1] >= 180, `慢响应回退 lastStart，第三次只隔 ${starts[2] - starts[1]}ms`)
})
