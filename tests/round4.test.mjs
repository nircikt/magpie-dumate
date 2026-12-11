// tests/round4.test.mjs —— 0.3.13 第四轮全面自检回归
// 目录策展：剔除网关 400「required headers invalid」死模型（BG-*、minimax-m4），
// 上游无 GPT；静态兜底收图能力按实测；chat 把该 400 映射成模型级 404。
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const gateDir = mkdtempSync(join(tmpdir(), "dum-gate-r4-"))
process.env.MAGPIE_DUMATE_GATE_DIR = gateDir
process.env.MAGPIE_DUMATE_MIN_INTERVAL_MS = "0"
process.env.MAGPIE_DUMATE_UPSTREAM_TIMEOUT_MS = "4000"
process.env.MAGPIE_DUMATE_BODY_IDLE_MS = "4000"

import test, { after } from "node:test"
import assert from "node:assert/strict"

after(() => rmSync(gateDir, { recursive: true, force: true }))

const { MAIN_CHAT_MODEL_IDS, filterMainModels, liveEntryOf } = await import("../src/models.mjs")
const { staticModels } = await import("../src/context.mjs")
const { createChatFetch } = await import("../src/chat.mjs")

const DEAD = ["BG-6-S", "BG-6.1-S", "BG-6.2-A", "BG-6.2-S", "minimax-m4", "glm-54", "ernie-v55-flash-preview", "doubao-seed-2-1-lite"]
const WORKING_ADDITIONS = ["kimi-k3", "qwen3.8-max", "qwen38-flash", "glm-5", "doubao-seed-2-0-pro", "qwen3.5-397b-a17b", "qwen3.5-35b-a3b", "ernie-4.5-turbo-vl-32k"]

test("R4 主力目录剔除实测死模型、补入实测可用模型", () => {
  for (const id of DEAD) assert.ok(!MAIN_CHAT_MODEL_IDS.includes(id), `死模型 ${id} 不应在主力目录`)
  for (const id of WORKING_ADDITIONS) assert.ok(MAIN_CHAT_MODEL_IDS.includes(id), `可用模型 ${id} 应进主力目录`)
  assert.ok(!MAIN_CHAT_MODEL_IDS.some((id) => /^gpt/i.test(id)), "上游无 GPT，主力目录不得含 gpt-*")
})

test("R4 filterMainModels 即便 live 目录含死模型也不暴露到默认视图", () => {
  const live = Object.fromEntries([...MAIN_CHAT_MODEL_IDS, ...DEAD].map((id) => [id, { id }]))
  const filtered = filterMainModels(live)
  for (const id of DEAD) assert.equal(filtered[id], undefined, `${id} 不应进默认视图`)
  assert.deepEqual(Object.keys(filtered), [...MAIN_CHAT_MODEL_IDS])
})

test("R4 静态兜底无 GPT/死模型，且与主力目录一致", () => {
  const s = staticModels()
  assert.equal(Object.keys(s).length, MAIN_CHAT_MODEL_IDS.length)
  for (const id of [...DEAD, "gpt-4o", "gpt-6-sol"]) assert.equal(s[id], undefined, `${id} 不应进静态兜底`)
})

test("R4 liveEntryOf 收图模型 attachment/image 为真（live 模态驱动）", () => {
  const e = liveEntryOf({
    id: "kimi-k3", name: "Kimi K3",
    limit: { input: 1048576, output: 1048576 },
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    thinking: { mode: "never" },
  })
  assert.equal(e.attachment, true)
  assert.equal(e.capabilities.input.image, true)
  assert.equal(e.capabilities.input.video, true)
  assert.equal(e.reasoning, false)
})

// ── chat：400 required headers → 模型级 404 ────────────────────
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"
const chatBody = JSON.stringify({ model: "BG-6-S", messages: [{ role: "user", content: "hi" }] })
function mkChat(fetchImpl, account = "acct-r4") {
  return createChatFetch({
    tokenManager: { getBearer: async () => "bearer", invalidate() {} },
    deviceId: "dev-1", accountId: account,
    getCreds: async () => ({ cookieHeader: "c", bceAccountId: account, uid: account }),
    fetchImpl,
  })
}

test("R4 网关 400 required headers invalid → 模型级 404 model_unavailable（kept，不杀账号）", async () => {
  const fetchFn = mkChat(async () => new Response(
    JSON.stringify({ error: { code: "invalid_request", message: "required headers invalid: bad request", type: "invalid_request_error" } }),
    { status: 400, headers: { "content-type": "application/json" } },
  ), "acct-r4-dead")
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(r.status, 404, "死模型应映射模型级 404 而非裸 400")
  assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
  const j = await r.json()
  assert.equal(j.error.code, "model_unavailable")
  assert.match(j.error.message, /不可用/)
})

test("R4 普通 400（非 required headers）原样透传，不误伤", async () => {
  const fetchFn = mkChat(async () => new Response(
    JSON.stringify({ error: { code: "invalid_request", message: "messages is required" } }),
    { status: 400, headers: { "content-type": "application/json" } },
  ), "acct-r4-badbody")
  const r = await fetchFn(CHAT_URL, { method: "POST", body: chatBody })
  assert.equal(r.status, 400)
  const j = await r.json()
  assert.match(j.error.message, /messages is required/)
})