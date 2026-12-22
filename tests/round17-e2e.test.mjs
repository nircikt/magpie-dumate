// tests/round17-e2e.test.mjs —— 真机 E2E 脚本的离线契约测试（不触达上游、不读真实凭据）
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { redact, readChatResponse, runLiveE2E } from "../scripts/e2e-live.mjs"

const SCRIPT = fileURLToPath(new URL("../scripts/e2e-live.mjs", import.meta.url))

test("R17-E1 脱敏函数覆盖 Bearer / Cookie / 敏感头，绝不原样回显", () => {
  const s = "Authorization: Bearer demo-token-123; bce-sessionid=demo-session-456; cookieHeader=demo-cookie-789"
  const out = redact(s, 500)
  assert.doesNotMatch(out, /demo-token-123|demo-session-456|demo-cookie-789/)
  assert.match(out, /Authorization: \[已脱敏\]/)
  assert.match(out, /bce-sessionid=\[已脱敏\]/)
})

test("R17-E2 SSE 与裸 JSON 聊天响应均可解析，错误信封/空内容明确失败", async () => {
  const sse = new Response('data: {"choices":[{"delta":{"content":"端到端"}}]}\n\ndata: {"choices":[{"delta":{"content":"正常"}}]}\n\ndata: [DONE]\n\n', {
    status: 200, headers: { "content-type": "text/event-stream" },
  })
  const r = await readChatResponse(sse)
  assert.equal(r.content, "端到端正常")
  assert.equal(r.doneSeen, true)
  assert.equal(r.chunks, 2)
  const json = await readChatResponse(new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } }))
  assert.equal(json.content, "ok")
  await assert.rejects(readChatResponse(new Response(JSON.stringify({ error: { message: "quota" } }), { status: 200, headers: { "content-type": "application/json" } })), /网关错误信封/)
  await assert.rejects(readChatResponse(new Response("rate limited", { status: 429 })), /HTTP 429/)
})

function makeFakePlugin({ fellBack = false, checkinOutcome = "claimed" } = {}) {
  const calls = []
  const auth = { access: "cookie:FAKE=1", metadata: { cookieHeader: "FAKE=1", bceAccountId: "u" } }
  const models = { "deepseek-v41-flash": { id: "deepseek-v41-flash" }, "kimi-k3": { id: "kimi-k3" } }
  if (fellBack) Object.defineProperty(models, Symbol.for("magpie.fellBack"), { value: true })
  const plugin = {
    provider: { models: async () => models },
    auth: {
      loader: async () => ({
        baseURL: "https://dumate-svc.baidu.com/gateway/apis/v1",
        fetch: async () => new Response('data: {"choices":[{"delta":{"content":"E2E_OK"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }),
      }),
      usage: async () => ({ note: "剩余 100 积分", remaining: 100 }),
      checkin: async () => { calls.push("checkin"); return { outcome: checkinOutcome, message: "签到+10；任务×2；抽奖×1" } },
    },
  }
  return { plugin, auth, calls }
}

test("R17-E3 runLiveE2E 全阶段通过并展示任务/抽奖覆盖", async () => {
  const { plugin, auth, calls } = makeFakePlugin()
  const report = await runLiveE2E({
    plugin, auth, includeRewards: true,
    fetchImpl: async () => new Response(JSON.stringify({ min: "1.0.100" }), { status: 200, headers: { "content-type": "application/json" } }),
  })
  assert.equal(report.ok, true, JSON.stringify(report.stages))
  assert.deepEqual(Object.keys(report.stages), ["models", "chat", "usage", "rewards", "clientVersion"])
  assert.equal(report.stages.models.detail.count, 2)
  assert.equal(report.stages.chat.detail.chars, 6)
  assert.equal(report.stages.rewards.detail.hasTasks, true)
  assert.equal(report.stages.rewards.detail.hasDraw, true)
  assert.deepEqual(calls, ["checkin"])
})

test("R17-E4 fellBack 与 checkin failed 被判 FAIL，--no-rewards 跳过奖励", async () => {
  const fake = makeFakePlugin({ fellBack: true, checkinOutcome: "failed" })
  const r1 = await runLiveE2E({ plugin: fake.plugin, auth: fake.auth, includeRewards: true, fetchImpl: async () => new Response(JSON.stringify({ min: "1.0.100" }), { status: 200, headers: { "content-type": "application/json" } }) })
  assert.equal(r1.ok, false)
  assert.equal(r1.stages.models.ok, false)
  assert.match(r1.stages.models.error, /静态快照/)
  assert.equal(r1.stages.rewards.ok, false)
  assert.match(r1.stages.rewards.error, /outcome=failed/)
  const r2 = await runLiveE2E({ plugin: fake.plugin, auth: fake.auth, includeRewards: false, fetchImpl: async () => new Response(JSON.stringify({ min: "1.0.100" }), { status: 200, headers: { "content-type": "application/json" } }) })
  assert.equal(r2.stages.rewards, undefined)
})

test("R17-E5 无 --live 参数直接拒绝执行，防止误触生产账号", () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /--live/)
})
