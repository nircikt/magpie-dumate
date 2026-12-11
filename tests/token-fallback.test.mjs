import assert from "node:assert/strict"
import test from "node:test"

import { createTokenManager } from "../src/token.mjs"

test("token/get：主站和第一个备用 host 5xx 时继续切到第二个备用 host", async () => {
  const calls = []
  const old = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    calls.push(u)
    if (u.startsWith("https://console.bce.baidu.com/") || u.startsWith("https://dumate.baidu.com/")) {
      return new Response(JSON.stringify({ code: 500, message: "upstream" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    }
    if (u.startsWith("https://www.dumate.cn/")) {
      return new Response(JSON.stringify({
        code: 0,
        result: { token: "backup-token", expired_at: new Date(Date.now() + 3_600_000).toISOString() },
      }), { status: 200, headers: { "content-type": "application/json" } })
    }
    throw new Error(`unexpected ${u}`)
  }
  try {
    const tm = createTokenManager({ deviceId: "1|windows." + "a".repeat(64), deviceIdFor: async () => "1|windows." + "a".repeat(64) })
    const token = await tm.getBearer({ cookieHeader: "bce-sessionid=x", csrftoken: "csrf" })
    assert.equal(token, "backup-token")
    assert.deepEqual(calls.map((u) => new URL(u).hostname), [
      "console.bce.baidu.com", "dumate.baidu.com", "www.dumate.cn",
    ])
  } finally {
    globalThis.fetch = old
  }
})
