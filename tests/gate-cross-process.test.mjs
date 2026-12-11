// tests/gate-cross-process.test.mjs —— 两个模块实例 = 两个 magpie host 进程
// 共享 %TEMP%/magpie-dumate-gates 状态，验证跨进程仍按同一账号间隔排队。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-cross-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "200"
process.env.MAGPIE_DUMATE_BACKOFF_BASE_MS = "300"

const A = await import("../src/chat.mjs?proc=a")
delete globalThis.__magpieDumateGates
const B = await import("../src/chat.mjs?proc=b")

after(() => rmSync(gateDir, { recursive: true, force: true }))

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

test("两个模块实例共享 lastStart：同账号第二个请求等满基础间隔", async () => {
  const starts = []
  const fn = async () => {
    starts.push(Date.now())
    await new Promise((r) => setTimeout(r, 20))
    return new Response("{}", { status: 200 })
  }
  await Promise.all([
    make(A, "acct-cross", fn)(CHAT_URL, { method: "POST", body }),
    make(B, "acct-cross", fn)(CHAT_URL, { method: "POST", body }),
  ])
  assert.equal(starts.length, 2)
  assert.ok(starts[1] - starts[0] >= 180, `跨模块只隔了 ${starts[1] - starts[0]}ms`)
  const files = readdirSync(gateDir).filter((f) => f.endsWith(".json"))
  assert.ok(files.length >= 1)
  const st = JSON.parse(readFileSync(join(gateDir, files[0]), "utf8"))
  assert.ok(st.lastStart > 0)
  assert.equal(st.interval, 200)
})

test("一个实例 429 抬高的 interval 会被另一个实例读到", async () => {
  const starts = []
  const limited = async () => {
    starts.push(Date.now())
    return new Response("rate", { status: 429 })
  }
  const ok = async () => {
    starts.push(Date.now())
    return new Response("{}", { status: 200 })
  }
  await Promise.all([
    make(A, "acct-cross-429", limited)(CHAT_URL, { method: "POST", body }),
    make(B, "acct-cross-429", ok)(CHAT_URL, { method: "POST", body }),
  ])
  assert.equal(starts.length, 2)
  assert.ok(starts[1] - starts[0] >= 280, `429 后另一个实例只隔了 ${starts[1] - starts[0]}ms`)
  const files = readdirSync(gateDir).filter((f) => f.endsWith(".json"))
  const states = files.map((f) => JSON.parse(readFileSync(join(gateDir, f), "utf8")))
  assert.ok(states.some((s) => s.interval >= 300), "429 的 interval 没有落盘")
})
